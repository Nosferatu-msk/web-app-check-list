import { Router, Response } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import prisma from '../models/prisma.js';
import { authMiddleware, AuthRequest } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { logAudit } from '../middleware/audit.js';
import {
  isMeaningfulText,
  startsWithValidChar,
  validateAndNormalizeReadings,
  validateTaskParameters,
  validateTaskFields,
  normalizeNumericParams,
  getRequiredParams,
} from '../utils/validation.js';
import { autoAssignISZHRequests, autoAssignBySerialNumber } from '../utils/requestBinding.js';
import { getCurrentSeason, getMskTime } from '../utils/season.js';

const router = Router();
router.use(authMiddleware);

import { getTeamEngineerIds } from '../utils/tmTeam.js';
import { getEngineerTeamTmId, canEngineEditVisit, releaseVisitEditLock } from '../utils/engineerTeam.js';

async function canAccessVisit(visitUserId: string | null, req: AuthRequest, visitId?: string): Promise<boolean> {
  if (req.userRole === 'admin') return true;
  if (!visitUserId) {
    // Визит без инженера (awaiting_assignment) — доступен ТМ и админу
    return req.userRole === 'tm' || req.userRole === 'admin';
  }
  if (visitUserId === req.userId) return true;
  // Проверка через visitEngineers — вторичный инженер тоже имеет доступ
  if (req.userRole === 'engineer' && visitId) {
    const ve = await prisma.visitEngineer.findFirst({
      where: { visitId, engineerId: req.userId as string },
    });
    if (ve) return true;
    
    // Инженер видит визиты коллег по команде ТМ
    const tmId = await getEngineerTeamTmId(req.userId as string);
    if (tmId) {
      const teamEngineerIds = await getTeamEngineerIds(tmId);
      if (teamEngineerIds.includes(visitUserId)) return true;
    }
  }
  if (req.userRole === 'tm') {
    const engineerIds = await getTeamEngineerIds(req.userId!);
    if (engineerIds.includes(visitUserId)) return true;
    // ТМ также имеет доступ, если его инженеры назначены через visitEngineers
    if (visitId) {
      const tmEngineerIds = await getTeamEngineerIds(req.userId!);
      const ve = await prisma.visitEngineer.findFirst({
        where: { visitId, engineerId: { in: tmEngineerIds } },
      });
      if (ve) return true;
    }
  }
  return false;
}

// ─── CHECK REQUESTS BY ADDRESS ───────────────────────────────
// Проверка наличия заявок по адресу для автоназначения
router.get('/check-requests', async (req: AuthRequest, res: Response) => {
  if (req.userRole !== 'engineer') {
    res.status(403).json({ error: 'Доступно только инженеру' });
    return;
  }

  const addressId = req.query.addressId as string;
  if (!addressId) {
    res.status(400).json({ error: 'Не указан addressId' });
    return;
  }

  // Поиск заявок «ИСЖ объекта» по адресу со статусами awaiting_assignment и planned
  // Заявки на конкретное оборудование не показываются — они привязываются при добавлении оборудования в визит
  const requests = await prisma.importedRequest.findMany({
    where: {
      matchedAddressId: addressId,
      equipmentType: { code: 'iszh_object' },
      visit: {
        status: { in: ['awaiting_assignment', 'planned'] },
      },
    },
    include: {
      equipmentType: { select: { id: true, name: true, code: true, specializationReq: true } },
      visit: {
        include: {
          visitEngineers: {
            include: { engineer: { select: { id: true, fullName: true } } },
          },
        },
      },
    },
    take: 10,
  });

  // Фильтрация: только заявки, где инженер ещё не назначен
  const availableRequests = requests.filter(r => {
    const visit = r.visit;
    if (!visit) return false;
    if (visit.visitEngineers.some(ve => ve.engineerId === req.userId)) return false;
    return true;
  });

  res.json({
    requests: availableRequests.map(r => ({
      id: r.id,
      externalRequestId: r.externalRequestId,
      equipmentType: r.equipmentType,
      visitStatus: r.visit?.status,
      visitId: r.visitId,
      assignedEngineers: r.visit?.visitEngineers.map(ve => ({
        id: ve.engineer.id,
        fullName: ve.engineer.fullName,
        isPrimary: ve.isPrimary,
      })) || [],
    })),
    canAutoAssign: true,
  });
});

// ─── VISITS ──────────────────────────────────────────────────
const createVisitSchema = z.object({
  addressId: z.string().uuid(),
  engineerName: z.string().min(1),
  dateStart: z.string().optional(),
  timeStart: z.string().optional(),
  season: z.enum(['summer', 'winter']).optional(),
  userId: z.string().uuid().optional(),
  autoAssignRequests: z.boolean().optional(),
});

router.post('/', validate(createVisitSchema), async (req: AuthRequest, res: Response) => {
  const { userId: targetUserId, autoAssignRequests, ...rest } = req.body;
  let visitUserId: string;

  if (req.userRole === 'engineer') {
    visitUserId = req.userId!;
  } else if (targetUserId) {
    visitUserId = targetUserId;
  } else if (req.userRole === 'tm' && rest.engineerName) {
    // ТМ не передал userId инженера — ищем по имени из списка инженеров ТМ
    const { getTeamEngineerIds } = await import('../utils/tmTeam.js');
    const engineerIds = await getTeamEngineerIds(req.userId as string);
    const engineer = await prisma.user.findFirst({
      where: { id: { in: engineerIds }, fullName: rest.engineerName },
    });
    visitUserId = engineer?.id || req.userId!;
  } else {
    visitUserId = req.userId!;
  }

  // Validate address access: engineer/tm can only use addresses assigned to their TM
  if (req.userRole === 'engineer') {
    const assignment = await prisma.tmEngineer.findUnique({ where: { engineerId: req.userId as string } });
    if (assignment) {
      const tmObject = await prisma.tmObject.findFirst({ where: { tmId: assignment.tmId, addressId: rest.addressId } });
      if (!tmObject) { res.status(403).json({ error: 'Адрес не закреплён за вашим ТМ' }); return; }
    } else { res.status(403).json({ error: 'Вы не привязаны к ТМ' }); return; }
  } else if (req.userRole === 'tm') {
    const tmObject = await prisma.tmObject.findFirst({ where: { tmId: req.userId as string, addressId: rest.addressId } });
    if (!tmObject) { res.status(403).json({ error: 'Адрес не закреплён за вами' }); return; }
  }

  // Проверка дубликатов: если инженер уже имеет визит по этому адресу на сегодня — вернуть его
  // Ищем визиты за сегодня (по дате dateStart) с теми же addressId и userId
  // Включаем статусы: not_started, planned, in_progress, completed (исключаем отправленные)
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const todayEnd = new Date();
  todayEnd.setHours(23, 59, 59, 999);

  if (req.userRole === 'engineer') {
    const existingVisit = await prisma.visit.findFirst({
      where: {
        addressId: rest.addressId,
        userId: req.userId,
        isDeleted: false,
        dateStart: {
          gte: todayStart,
          lte: todayEnd,
        },
        status: {
          in: ['not_started', 'planned', 'in_progress', 'completed'],
        },
      },
      include: { address: true, tasks: { include: taskInclude }, visitEngineers: true },
      orderBy: { createdAt: 'asc' }, // Возвращаем самый старый визит
    });
    
    if (existingVisit) {
      // Если визит завершён — переводим в in_progress (инженер продолжит работу)
      if (existingVisit.status === 'completed') {
        await prisma.visit.update({
          where: { id: existingVisit.id },
          data: { status: 'in_progress' },
        });
        existingVisit.status = 'in_progress';
      }
      
      res.status(200).json({ ...existingVisit, existingVisit: true });
      return;
    }
  }

  // Автоподстановка contractId из tm_objects (инженер → ТМ → адрес → договор)
  let autoContractId: string | null = null;
  if (!rest.contractId) {
    const tmId = req.userRole === 'engineer'
      ? (await prisma.tmEngineer.findUnique({ where: { engineerId: req.userId as string } }))?.tmId
      : req.userRole === 'tm' ? req.userId as string : null;
    if (tmId) {
      const tmObject = await prisma.tmObject.findFirst({
        where: { tmId, addressId: rest.addressId },
        select: { contractId: true },
      });
      if (tmObject?.contractId) autoContractId = tmObject.contractId;
    }
  }

  const visit = await prisma.visit.create({
    data: {
      ...rest,
      userId: visitUserId,
      dateStart: new Date(),
      timeStart: rest.timeStart || getMskTime(),
      season: rest.season || getCurrentSeason(),
      status: req.userRole !== 'engineer' && targetUserId ? 'planned' : 'not_started',
      assignedById: req.userRole !== 'engineer' && targetUserId ? req.userId : null,
      assignedAt: req.userRole !== 'engineer' && targetUserId ? new Date() : null,
      contractId: autoContractId || rest.contractId || null,
    },
    include: { address: true, tasks: { include: taskInclude }, visitEngineers: true },
  });
  await logAudit({ userId: req.userId, action: 'create', entityType: 'visit', entityId: visit.id, newValue: req.body, ipAddress: req.ip, userAgent: req.headers['user-agent'] });

  // Автоназначение на заявки по адресу
  const autoAssignedRequests: any[] = [];
  console.log(`[autoAssign] check: visit=${visit.id} autoAssign=${autoAssignRequests} role=${req.userRole} address=${rest.addressId}`);
  if (autoAssignRequests) {
    const engineer = await prisma.user.findUnique({
      where: { id: req.userId as string },
      select: { fullName: true },
    });

    const visitDate = rest.dateStart ? new Date(rest.dateStart) : new Date();
    
    // 1. Поиск заявок «ИСЖ объекта» по адресу
    const requests = await prisma.importedRequest.findMany({
      where: {
        matchedAddressId: rest.addressId,
        equipmentType: { code: 'iszh_object' },
        startDate: { lte: visitDate },
        deadline: { gte: visitDate },
      },
      include: {
        equipmentType: true,
        visit: {
          include: {
            visitEngineers: true,
          },
        },
      },
      orderBy: { importedAt: 'asc' },
    });

    // Защита от дубликатов по периоду
    const seenPeriods = new Set<string>();
    const uniqueRequests = requests.filter(r => {
      const periodKey = `${r.startDate?.toISOString()}_${r.deadline?.toISOString()}`;
      if (seenPeriods.has(periodKey)) return false;
      seenPeriods.add(periodKey);
      return true;
    });

    console.log(`[autoAssign] visit=${visit.id} address=${rest.addressId} engineer=${req.userId} found=${uniqueRequests.length} unique requests (from ${requests.length} total)`, uniqueRequests.map(r => ({ id: r.id, ext: r.externalRequestId, visitStatus: r.visit?.status })));

    for (const request of uniqueRequests) {
      const existingLink = await prisma.visitRequest.findUnique({
        where: {
          visitId_importedRequestId: {
            visitId: visit.id,
            importedRequestId: request.id,
          },
        },
      });
      if (existingLink) continue;

      // Связать визит инженера с заявкой
      await prisma.visitRequest.create({
        data: {
          visitId: visit.id,
          importedRequestId: request.id,
        },
      });

      // Перенаправить ImportedRequest.visitId на рабочий визит инженера
      await prisma.importedRequest.update({
        where: { id: request.id },
        data: { visitId: visit.id },
      });

      // Синхронизировать contractId из заявки в визит (если ещё не установлен)
      if (request.contractId && !visit.contractId) {
        await prisma.visit.update({
          where: { id: visit.id },
          data: { contractId: request.contractId },
        });
        visit.contractId = request.contractId;
      }

      // Назначить инженера на визит
      if (!visit.visitEngineers?.some((ve: any) => ve.engineerId === req.userId)) {
        const isPrimary = !(visit as any)._primaryAssigned;
        await prisma.visitEngineer.create({
          data: {
            visitId: visit.id,
            engineerId: req.userId!,
            isPrimary: isPrimary,
            assignedBy: req.userId!,
          },
        });
        if (isPrimary) {
          await prisma.visit.update({
            where: { id: visit.id },
            data: {
              engineerName: engineer?.fullName || '',
              status: 'not_started',
            },
          });
          (visit as any)._primaryAssigned = true;
          (visit as any).visitEngineers = [...(visit.visitEngineers || []), { engineerId: req.userId }];
        }
      }

      await prisma.requestAssignmentLog.create({
        data: {
          importedRequestId: request.id,
          action: 'assigned',
          engineerId: req.userId,
          performedBy: req.userId,
          reason: 'Автоматически при создании визита',
        },
      });

      autoAssignedRequests.push({
        requestId: request.id,
        externalRequestId: request.externalRequestId,
        visitId: visit.id,
      });
    }
  }

  res.status(201).json({ ...visit, autoAssignedRequests });
});

router.get('/', async (req: AuthRequest, res: Response) => {
  const page = parseInt(req.query.page as string) || 1;
  const pageSize = parseInt(req.query.pageSize as string) || 20;
  const status = req.query.status as string;
  const statuses = req.query.statuses as string;
  const search = req.query.search as string;
  const dateFrom = req.query.date_from as string;
  const dateTo = req.query.date_to as string;
  const includeDeleted = req.query.include_deleted === 'true';
  const contractIdFilter = req.query.contractId as string;
  const periodMonth = req.query.periodMonth as string;
  const periodYear = req.query.periodYear as string;

  const where: any = {};
  if (!includeDeleted) where.isDeleted = false;
  if (contractIdFilter) where.contractId = contractIdFilter;

  // Фильтр по периоду (месяц/год)
  if (periodMonth && periodYear) {
    const monthNum = parseInt(periodMonth);
    const yearNum = parseInt(periodYear);
    const startDate = new Date(yearNum, monthNum - 1, 1);
    const endDate = new Date(yearNum, monthNum, 0, 23, 59, 59);
    where.dateStart = { ...where.dateStart, gte: startDate, lte: endDate };
  }

  if (req.userRole === 'engineer') {
    // Инженер видит визиты, где он основной (userId) или назначен через visitEngineers
    // А также визиты других инженеров из своей команды ТМ
    const tmId = await getEngineerTeamTmId(req.userId as string);
    let teamEngineerIds: string[] = [];
    if (tmId) {
      teamEngineerIds = await getTeamEngineerIds(tmId);
    }
    
    where.AND = [
      ...(where.AND || []),
      { OR: [
        { userId: req.userId },
        { visitEngineers: { some: { engineerId: req.userId } } },
        { userId: { in: teamEngineerIds } }, // Визиты коллег по команде
      ]}
    ];
  } else if (req.userRole === 'tm') {
    // ТМ видит визиты по своим договорам
    const tmContracts = await prisma.contract.findMany({
      where: { tmId: req.userId!, module: 'to' },
      select: { id: true },
    });
    const contractIds = tmContracts.map(c => c.id);

    const engineerIds = await getTeamEngineerIds(req.userId!);
    // ТМ видит визиты по своим договорам ИЛИ визиты своих инженеров
    if (req.query.user_id && engineerIds.includes(req.query.user_id as string)) {
      // Фильтр по конкретному инженеру
      where.AND = [
        ...(where.AND || []),
        { userId: req.query.user_id },
      ];
    } else {
      // Все визиты ТМ: по договорам или по инженерам
      where.AND = [
        ...(where.AND || []),
        { OR: [
          { contractId: { in: contractIds } },
          { userId: { in: engineerIds } },
        ]},
      ];
    }
  } else if (req.userRole === 'admin') {
    if (req.query.user_id) where.userId = req.query.user_id;
  }

  if (statuses) {
    const statusList = statuses.split(',').filter(Boolean);
    if (statusList.length > 0) where.status = { in: statusList };
  } else if (status) {
    where.status = status;
  } else {
    // По умолчанию исключаем awaiting_assignment (это заявки, не визиты)
    where.status = { not: 'awaiting_assignment' };
  }
  if (search) {
    // Мульти-словесный поиск: разбиваем запрос на слова, игнорируем слова < 2 символов
    const words = search.trim().split(/\s+/).filter(w => w.length >= 2);
    const searchWords = words.length > 0 ? words : [search.trim()];
    
    // Создаем условия для каждого слова (ILIKE для нечувствительности к регистру)
    const wordConditions = searchWords.map(word => `%${word}%`);
    
    // Используем сырой SQL для поиска — адрес должен содержать ВСЕ слова
    const matchedAddresses = await prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM addresses WHERE ${searchWords.map((_, i) => `(full_address ILIKE $${i + 1} OR object_code ILIKE $${i + 1})`).join(' AND ')}`,
      ...wordConditions
    );
    const matchedIds = matchedAddresses.map(a => a.id);
    where.AND = [
      ...(where.AND || []),
      { addressId: { in: matchedIds } },
    ];
  }
  if (dateFrom) where.dateStart = { ...where.dateStart, gte: new Date(dateFrom) };
  if (dateTo) where.dateStart = { ...where.dateStart, lte: new Date(dateTo) };

  // Для globalStats — те же фильтры, но БЕЗ фильтра по статусам
  const { status: _statusFilter, ...statsWhere } = where;

  const [dataRaw, total, statusCounts] = await Promise.all([
    prisma.visit.findMany({
      where, skip: (page - 1) * pageSize, take: pageSize,
      orderBy: { dateStart: 'desc' },
      include: {
        address: true,
        contract: { select: { id: true, number: true } },
        user: { select: { id: true, fullName: true, email: true, specializationVik: true, specializationIszh: true, specializationGpm: true, specializationDgu: true, specializationIbp: true } },
        assignedBy: { select: { id: true, fullName: true, email: true } },
        deletedBy: { select: { id: true, fullName: true, email: true } },
        importedRequests: { select: { externalRequestId: true } },
        visitRequests: {
          select: {
            importedRequest: { select: { externalRequestId: true } },
          },
        },
        visitEngineers: { include: { engineer: { select: { id: true, fullName: true, email: true, specializationVik: true, specializationIszh: true, specializationGpm: true, specializationDgu: true, specializationIbp: true } } } },
        _count: { select: { tasks: true } },
      },
    }),
    prisma.visit.count({ where }),
    prisma.visit.groupBy({
      by: ['status'],
      where: statsWhere,
      _count: { status: true },
    }),
  ]);

  // Объединяем заявки из importedRequests и visitRequests
  const data = dataRaw.map(v => {
    const directRequests = v.importedRequests.map(r => r.externalRequestId);
    const linkedRequests = v.visitRequests.map(vr => vr.importedRequest.externalRequestId);
    const allRequestIds = [...new Set([...directRequests, ...linkedRequests])];
    return {
      ...v,
      importedRequests: allRequestIds.map(id => ({ externalRequestId: id })),
      visitRequests: undefined, // не возвращаем промежуточную таблицу
    };
  });

  const globalStats = {
    total,
    planned: 0,
    inProgress: 0,
    completed: 0,
  };
  for (const sc of statusCounts) {
    const count = sc._count.status;
    if (['planned', 'not_started', 'awaiting_assignment'].includes(sc.status)) globalStats.planned += count;
    else if (sc.status === 'in_progress') globalStats.inProgress += count;
    else if (['completed', 'sent', 'sent_by_engineer', 'sent_by_tm', 'corrected_by_tm'].includes(sc.status)) globalStats.completed += count;
  }
  res.json({ data, total, page, pageSize, globalStats });
});

const taskInclude = {
  equipmentType: true,
  roomType: true,
  photos: true,
  objectEquipment: true,
  equipmentItems: {
    orderBy: { sortOrder: 'asc' as const },
    include: {
      objectEquipment: true,
      photos: true,
    },
  },
};

router.get('/:id', async (req: AuthRequest, res: Response) => {
  const visit = await prisma.visit.findUnique({
    where: { id: req.params.id as string },
    include: {
      address: true,
      contract: { select: { id: true, number: true } },
      user: { select: { id: true, fullName: true, email: true } },
      assignedBy: { select: { id: true, fullName: true, email: true } },
      importedRequests: { select: { externalRequestId: true } },
      visitRequests: {
        select: {
          importedRequest: { select: { externalRequestId: true } },
        },
      },
      visitEngineers: { include: { engineer: { select: { id: true, fullName: true, email: true } } } },
      tasks: {
        orderBy: { sortOrder: 'asc' },
        include: taskInclude,
      },
    },
  });
  if (!visit) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (!(await canAccessVisit(visit.userId, req, visit.id))) { res.status(403).json({ error: 'Доступ запрещён' }); return; }

  // Синхронизация roomTypeCode из objectEquipment в задачи (для старых визитов)
  // Если задача имеет objectEquipmentId, но roomTypeCode отсутствует — подтягиваем из objectEquipment
  let syncCount = 0;
  for (const task of visit.tasks) {
    if (task.objectEquipmentId && !task.roomTypeCode && task.objectEquipment?.roomTypeCode) {
      await prisma.task.update({
        where: { id: task.id },
        data: { roomTypeCode: task.objectEquipment.roomTypeCode },
      });
      task.roomTypeCode = task.objectEquipment.roomTypeCode;
      syncCount++;
    }
  }
  if (syncCount > 0) {
    console.log(`[visit/get] Синхронизировано roomTypeCode для ${syncCount} задач визита ${visit.id.slice(0,8)}`);
  }

  // Объединяем заявки из importedRequests и visitRequests
  const directRequests = visit.importedRequests.map(r => r.externalRequestId);
  const linkedRequests = visit.visitRequests.map(vr => vr.importedRequest.externalRequestId);
  const allRequestIds = [...new Set([...directRequests, ...linkedRequests])];
  const visitResult = { ...visit, importedRequests: allRequestIds.map(id => ({ externalRequestId: id })), visitRequests: undefined };

  // Filter tasks by engineer's specialization
  if (req.userRole === 'engineer') {
    const engineer = await prisma.user.findUnique({
      where: { id: req.userId as string },
      select: { specializationVik: true, specializationIszh: true, specializationGpm: true, specializationDgu: true, specializationIbp: true },
    });
    if (engineer) {
      const activeSpecs: string[] = [];
      if (engineer.specializationVik) activeSpecs.push('vik');
      if (engineer.specializationIszh) activeSpecs.push('iszh');
      if (engineer.specializationGpm) activeSpecs.push('gpm');
      if (engineer.specializationDgu) activeSpecs.push('dgu');
      if (engineer.specializationIbp) activeSpecs.push('ibp');

      // Only filter if engineer has some but not all specializations
      if (activeSpecs.length > 0 && activeSpecs.length < 5) {
        visit.tasks = visit.tasks.filter(t => t.equipmentType && activeSpecs.includes(t.equipmentType.specializationReq || ''));
      }
    }
    
    // Добавляем информацию о возможности редактирования для инженера
    const editCheck = await canEngineEditVisit(visit.id, req.userId as string);
    (visitResult as any).canEdit = editCheck.canEdit;
    (visitResult as any).canEditReason = editCheck.reason;
    (visitResult as any).currentEditor = editCheck.editor || null;
    (visitResult as any).isOwnVisit = visit.userId === req.userId;
  }

  res.json(visitResult);
});

const updateVisitSchema = z.object({
  addressId: z.string().uuid().optional(),
  engineerName: z.string().min(1).optional(),
  dateStart: z.string().optional(),
  timeStart: z.string().optional(),
  season: z.enum(['summer', 'winter']).optional(),
});

router.put('/:id', validate(updateVisitSchema), async (req: AuthRequest, res: Response) => {
  const existing = await prisma.visit.findUnique({ where: { id: req.params.id as string } });
  if (!existing) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (!(await canAccessVisit(existing.userId, req, existing.id))) { res.status(403).json({ error: 'Доступ запрещён' }); return; }
  
  // Проверка для инженера: может ли он редактировать этот визит
  if (req.userRole === 'engineer') {
    const editCheck = await canEngineEditVisit(existing.id, req.userId as string);
    if (!editCheck.canEdit) {
      res.status(403).json({ error: editCheck.reason || 'Редактирование запрещено' }); return;
    }
  }

  const isTmCorrection = (req.userRole === 'tm' || req.userRole === 'admin') && existing.userId !== req.userId;

  const visit = await prisma.visit.update({
    where: { id: req.params.id as string },
    data: {
      addressId: req.body.addressId,
      engineerName: req.body.engineerName,
      // dateStart, timeStart, season — фиксированы при создании, не обновляются
      tmCorrected: isTmCorrection ? true : existing.tmCorrected,
      status: isTmCorrection && existing.status === 'completed' ? 'corrected_by_tm' : undefined,
    },
    include: { address: true, tasks: { include: taskInclude } },
  });
  await logAudit({ userId: req.userId, action: 'update', entityType: 'visit', entityId: visit.id, newValue: req.body, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
  res.json(visit);
});

router.delete('/:id', async (req: AuthRequest, res: Response) => {
  const existing = await prisma.visit.findUnique({ where: { id: req.params.id as string } });
  if (!existing) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (!(await canAccessVisit(existing.userId, req, existing.id))) { res.status(403).json({ error: 'Доступ запрещён' }); return; }
  
  // Инженер может удалить только свой визит (созданный им)
  if (req.userRole === 'engineer' && existing.userId !== req.userId) {
    res.status(403).json({ error: 'Вы можете удалять только свои визиты' }); return;
  }

  // Снимаем привязки к заявкам и назначения инженеров перед удалением
  const visitRequests = await prisma.visitRequest.findMany({
    where: { visitId: req.params.id as string },
    include: { importedRequest: { select: { equipmentTypeId: true } } },
  });

  if (visitRequests.length > 0) {
    // Удаляем связи VisitRequest
    await prisma.visitRequest.deleteMany({ where: { visitId: req.params.id as string } });

    // Удаляем назначения инженеров (VisitEngineer)
    await prisma.visitEngineer.deleteMany({ where: { visitId: req.params.id as string } });

    // Группируем заявки по типу оборудования — для каждой группы свой виртуальный визит
    const byType = new Map<string, string[]>();
    for (const vr of visitRequests) {
      const type = vr.importedRequest.equipmentTypeId;
      if (!byType.has(type)) byType.set(type, []);
      byType.get(type)!.push(vr.importedRequestId);
    }

    for (const [, requestIds] of byType) {
      const virtualVisit = await prisma.visit.create({
        data: {
          addressId: existing.addressId,
          contractId: existing.contractId,
          engineerName: '',
          userId: null,
          dateStart: existing.dateStart,
          timeStart: existing.timeStart,
          season: existing.season,
          status: 'awaiting_assignment',
        },
      });

      await prisma.importedRequest.updateMany({
        where: { id: { in: requestIds } },
        data: { visitId: virtualVisit.id },
      });
    }
  }

  await prisma.visit.update({
    where: { id: req.params.id as string },
    data: {
      isDeleted: true,
      deletedById: req.userId,
      deletedAt: new Date(),
    },
  });
  await logAudit({ userId: req.userId, action: 'delete', entityType: 'visit', entityId: req.params.id as string, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
  res.json({ message: 'Визит удалён' });
});

// ─── CLONE VISIT ──────────────────────────────────────────────────
router.post('/:id/clone', async (req: AuthRequest, res: Response) => {
  const sourceVisitId = req.params.id as string;

  // 1. Загрузить исходный визит с задачами
  const source = await prisma.visit.findUnique({
    where: { id: sourceVisitId },
    include: {
      tasks: {
        include: {
          equipmentType: { select: { code: true, specializationReq: true } },
          objectEquipment: true,
          equipmentItems: { include: { objectEquipment: true } },
        },
      },
      address: true,
      visitEngineers: true,
    },
  });
  if (!source) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (source.isDeleted) { res.status(404).json({ error: 'Визит удалён' }); return; }

  // 2. Проверить статус
  const allowedStatuses = ['completed', 'sent', 'sent_by_engineer', 'sent_by_tm', 'corrected_by_tm'];
  if (!allowedStatuses.includes(source.status)) {
    res.status(400).json({ error: 'Визит должен быть завершён для клонирования' }); return;
  }

  // 3. Проверка доступа
  const isOwner = source.userId === req.userId;
  const isTm = req.userRole === 'tm';
  const isAdmin = req.userRole === 'admin';

  if (!isOwner && !isTm && !isAdmin) {
    // Проверка: инженер из команды
    const { getTeamEngineerIds } = await import('../utils/tmTeam.js');
    // Найти ТМ текущего инженера
    const assignment = await prisma.tmEngineer.findUnique({ where: { engineerId: req.userId as string } });
    const teamIds = assignment ? await getTeamEngineerIds(assignment.tmId) : [];
    const isTeammate = source.userId ? teamIds.includes(source.userId) : false;
    const isAssigned = source.visitEngineers.some(ve => ve.engineerId === req.userId);
    if (!isTeammate && !isAssigned) {
      res.status(403).json({ error: 'Нет доступа к визиту' }); return;
    }
  }
  if (isTm && !isAdmin) {
    const tmObj = await prisma.tmObject.findFirst({ where: { tmId: req.userId, addressId: source.addressId } });
    if (!tmObj) {
      res.status(403).json({ error: 'Адрес не закреплён за вами' }); return;
    }
  }

  // 4. Проверка блокировки редактирования
  if (source.editingEngineerId && source.editingEngineerId !== req.userId) {
    res.status(423).json({ error: 'Визит сейчас редактируется другим инженером' }); return;
  }

  // 5. Защита от дубликатов: активный визит в текущем месяце
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const cloneUserId = (isTm || isAdmin) ? (source.userId || req.userId!) : req.userId!;
  const existingActive = await prisma.visit.findFirst({
    where: {
      addressId: source.addressId,
      userId: cloneUserId,
      isDeleted: false,
      status: { in: ['not_started', 'planned', 'in_progress'] },
      dateStart: { gte: monthStart },
    },
  });
  if (existingActive) {
    res.status(409).json({
      error: 'ACTIVE_VISIT_EXISTS',
      message: 'У вас уже есть активный визит по этому адресу в текущем месяце',
      existingVisitId: existingActive.id,
    });
    return;
  }

  // 6. Определить userId и engineerName для клона
  let cloneEngineerName = source.engineerName;
  let cloneStatus: string = 'not_started';
  const isCloningColleague = !isOwner && !isTm && !isAdmin;

  if (isOwner && !isCloningColleague) {
    // Инженер клонирует свой визит — берёт своё ФИО
    const engineer = await prisma.user.findUnique({ where: { id: req.userId! }, select: { fullName: true } });
    cloneEngineerName = engineer?.fullName || '';
    cloneStatus = 'not_started';
  } else if (isCloningColleague) {
    // Инженер клонирует визит коллеги — берёт своё ФИО, фильтрует по специализации
    const engineer = await prisma.user.findUnique({ where: { id: req.userId! }, select: { fullName: true, specializationVik: true, specializationIszh: true, specializationGpm: true, specializationDgu: true, specializationIbp: true } });
    cloneEngineerName = engineer?.fullName || '';
    cloneStatus = 'not_started';
  } else if (isTm || isAdmin) {
    // ТМ/админ клонирует — сохраняем данные инженера из исходного визита
    cloneEngineerName = source.engineerName;
    cloneStatus = 'planned';
  }

  // 7. Фильтрация задач по специализации (если инженер клонирует визит коллеги)
  let tasksToClone = source.tasks;
  if (isCloningColleague) {
    const engineer = await prisma.user.findUnique({
      where: { id: req.userId! },
      select: { specializationVik: true, specializationIszh: true, specializationGpm: true, specializationDgu: true, specializationIbp: true },
    });
    const hasAnySpec = engineer && (engineer.specializationVik || engineer.specializationIszh || engineer.specializationGpm || engineer.specializationDgu || engineer.specializationIbp);
    if (hasAnySpec) {
      tasksToClone = source.tasks.filter(t => {
        const specReq = t.equipmentType?.specializationReq;
        if (!specReq) return true; // универсальная задача
        if (specReq === 'vik' && engineer.specializationVik) return true;
        if (specReq === 'iszh' && engineer.specializationIszh) return true;
        if (specReq === 'gpm' && engineer.specializationGpm) return true;
        if (specReq === 'dgu' && engineer.specializationDgu) return true;
        if (specReq === 'ibp' && engineer.specializationIbp) return true;
        return false;
      });
    }
    // Если нет специализаций — копируются все задачи (fallback)
  }

  // 8. Транзакция: создание визита + задач + привязка заявок
  const result = await prisma.$transaction(async (tx) => {
    // a. Создать визит
    const cloneDate = new Date();
    const cloneTime = getMskTime();
    const cloneSeason = getCurrentSeason();

    // contractId из tm_objects
    let autoContractId: string | null = null;
    const tmId = req.userRole === 'engineer'
      ? (await tx.tmEngineer.findUnique({ where: { engineerId: req.userId as string } }))?.tmId
      : req.userRole === 'tm' ? req.userId as string : null;
    if (tmId) {
      const tmObj = await tx.tmObject.findFirst({ where: { tmId, addressId: source.addressId }, select: { contractId: true } });
      if (tmObj?.contractId) autoContractId = tmObj.contractId;
    }

    const newVisit = await tx.visit.create({
      data: {
        userId: cloneUserId,
        addressId: source.addressId,
        contractId: autoContractId || source.contractId || null,
        engineerName: cloneEngineerName,
        dateStart: cloneDate,
        timeStart: cloneTime,
        season: cloneSeason,
        status: cloneStatus as any,
        isMultiSpecialist: (isTm || isAdmin) ? source.isMultiSpecialist : false,
        assignedById: (isTm || isAdmin) ? req.userId : null,
        assignedAt: (isTm || isAdmin) ? new Date() : null,
      },
    });

    // b. Создать задачи
    for (const task of tasksToClone) {
      const newTask = await tx.task.create({
        data: {
          visitId: newVisit.id,
          taskType: task.taskType,
          equipmentTypeId: task.equipmentTypeId,
          roomTypeId: task.roomTypeId,
          roomTypeCode: task.roomTypeCode,
          objectEquipmentId: task.objectEquipmentId,
          brand: task.brand,
          model: task.model,
          serialNumber: task.serialNumber,
          sortOrder: task.sortOrder,
          status: 'not_started',
          parameters: Prisma.JsonNull,
          selectedRecommendationIds: [],
          additionalRecommendations: null,
          conclusion: null,
        },
      });

      // c. Копировать TaskEquipmentItem для group_climate
      if (task.taskType === 'group_climate' && task.equipmentItems.length > 0) {
        for (const item of task.equipmentItems) {
          await tx.taskEquipmentItem.create({
            data: {
              taskId: newTask.id,
              objectEquipmentId: item.objectEquipmentId,
              sortOrder: item.sortOrder,
            },
          });
        }
      }
    }

    // d. Копировать visitEngineers (только если ТМ/админ и исходный визит мульти-специалистный)
    if ((isTm || isAdmin) && source.visitEngineers.length > 0) {
      for (const ve of source.visitEngineers) {
        await tx.visitEngineer.create({
          data: {
            visitId: newVisit.id,
            engineerId: ve.engineerId,
            isPrimary: ve.isPrimary,
            assignedBy: req.userId!,
          },
        });
      }
    }

    // e. AuditLog (в транзакции)
    await tx.visit.update({
      where: { id: newVisit.id },
      data: { contractId: autoContractId || source.contractId || null },
    });

    return { id: newVisit.id, tasksCount: tasksToClone.length, visitDate: newVisit.dateStart, contractId: newVisit.contractId };
  });

  // 9. Автопривязка заявок (ВНЕ транзакции — если привязка не удалась, это не критично)
  try {
    // ИСЖ заявки
    await autoAssignISZHRequests({
      addressId: source.addressId,
      visitId: result.id,
      visitDate: result.visitDate,
      contractId: result.contractId,
      engineerId: cloneUserId,
      options: {
        createVisitEngineer: false,
        createAssignmentLog: true,
        reason: 'Автоматически при клонировании визита',
      },
    });

    // Не-ИСЖ заявки по serialNumber
    const tasksForBinding = tasksToClone.map(t => ({
      id: t.id,
      taskType: t.taskType,
      equipmentTypeCode: t.equipmentType?.code,
      serialNumber: t.serialNumber,
      objectEquipment: t.objectEquipment ? { serialNumber: t.objectEquipment.serialNumber, equipmentTypeCode: t.objectEquipment.equipmentTypeCode } : null,
      equipmentItems: t.equipmentItems.map(ei => ({
        objectEquipment: { serialNumber: ei.objectEquipment.serialNumber, equipmentTypeCode: ei.objectEquipment.equipmentTypeCode },
      })),
    }));
    await autoAssignBySerialNumber({
      addressId: source.addressId,
      visitId: result.id,
      visitDate: result.visitDate,
      contractId: result.contractId,
      tasks: tasksForBinding,
      options: {
        createAssignmentLog: true,
        engineerId: cloneUserId,
        reason: 'Автоматически при клонировании визита',
      },
    });
  } catch (bindErr) {
    console.error('[visit/clone] Ошибка автопривязки заявок (не критично):', bindErr);
  }

  // 10. Записать в AuditLog
  await logAudit({
    userId: req.userId,
    action: 'visit_cloned',
    entityType: 'visit',
    entityId: result.id,
    oldValue: { sourceVisitId },
    newValue: { tasksCount: result.tasksCount },
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  res.status(201).json({
    id: result.id,
    sourceVisitId,
    tasksCount: result.tasksCount,
    message: `Визит успешно клонирован. Создано ${result.tasksCount} задач.`,
  });
});

router.post('/:id/complete', async (req: AuthRequest, res: Response) => {
  const existing = await prisma.visit.findUnique({
    where: { id: req.params.id as string },
    include: {
      tasks: {
        include: {
          equipmentType: { select: { photosRequired: true, name: true, code: true } },
          photos: { select: { id: true } },
          equipmentItems: { include: { photos: { select: { id: true } } } },
          objectEquipment: { select: { serialNumber: true, equipmentTypeCode: true, brand: true, model: true } },
        },
      },
    },
  });
  if (!existing) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (!(await canAccessVisit(existing.userId, req, existing.id))) { res.status(403).json({ error: 'Доступ запрещён' }); return; }

  // Проверка обязательных фото (учитываем фото через equipmentItems для group_climate)
  const tasksMissingPhotos = existing.tasks.filter(task => {
    const required = task.equipmentType?.photosRequired || 0;
    const directPhotos = task.photos?.length || 0;
    const itemPhotos = task.equipmentItems?.reduce((sum, item) => sum + (item.photos?.length || 0), 0) || 0;
    const actual = Math.max(directPhotos, itemPhotos);
    return required > 0 && actual < required;
  });

  if (tasksMissingPhotos.length > 0) {
    const taskNames = tasksMissingPhotos.map(t => t.equipmentType?.name || 'оборудование').join(', ');
    res.status(400).json({
      error: `Нельзя завершить визит: для оборудования (${taskNames}) не загружены обязательные фото`,
      tasksMissingPhotos: tasksMissingPhotos.map(t => {
        const directPhotos = t.photos?.length || 0;
        const itemPhotos = t.equipmentItems?.reduce((sum, item) => sum + (item.photos?.length || 0), 0) || 0;
        return {
          taskId: t.id,
          equipmentName: t.equipmentType?.name,
          required: t.equipmentType?.photosRequired,
          actual: Math.max(directPhotos, itemPhotos),
        };
      }),
    });
    return;
  }

  // Проверка: все задачи должны быть выполнены (не в статусе not_started)
  const notStartedTasks = existing.tasks.filter(t => t.status === 'not_started');
  if (notStartedTasks.length > 0) {
    const taskNames = notStartedTasks.map(t => t.equipmentType?.name || 'оборудование').join(', ');
    res.status(400).json({
      error: `Нельзя завершить визит: ${notStartedTasks.length} задач(а) не начаты (${taskNames}). Выполните или удалите их.`,
      notStartedTasks: notStartedTasks.map(t => ({
        taskId: t.id,
        equipmentName: t.equipmentType?.name,
      })),
    });
    return;
  }

  // Автозаполнение brand/model/serialNumber из ObjectEquipment, если в задаче они пустые
  // Решает проблему: админ обновил OE, но задача хранит старые пустые значения
  for (const task of existing.tasks) {
    if (task.taskType === 'group_climate' || !task.objectEquipment) continue;
    const oe = task.objectEquipment as any;
    const updateData: Record<string, string> = {};
    if ((!task.brand || !task.brand.trim()) && oe.brand && oe.brand.trim()) {
      updateData.brand = oe.brand;
    }
    if ((!task.model || !task.model.trim()) && oe.model && oe.model.trim()) {
      updateData.model = oe.model;
    }
    if ((!task.serialNumber || !task.serialNumber.trim()) && oe.serialNumber && oe.serialNumber.trim()) {
      updateData.serialNumber = oe.serialNumber;
    }
    if (Object.keys(updateData).length > 0) {
      await prisma.task.update({ where: { id: task.id }, data: updateData });
      // Обновляем локальный объект для последующей валидации
      Object.assign(task, updateData);
    }
  }

  // Проверка: обязательные параметры задач (показания, модели, серийные номера)
  const tasksWithInvalidParams: { taskId: string; equipmentName: string; errors: string[] }[] = [];
  for (const task of existing.tasks) {
    if (task.status === 'completed' || task.status === 'in_progress') {
      const eqCode = task.equipmentType?.code || '';
      const paramErrors = validateTaskParameters(task.parameters as Record<string, any> | null, eqCode);
      // Для group_climate задач brand/model/serial хранятся в equipmentItems, не в задаче
      const fieldErrs = task.taskType === 'group_climate'
        ? []
        : validateTaskFields({ brand: task.brand, model: task.model, serialNumber: task.serialNumber });
      const allErrors = [...paramErrors.map(e => e.message), ...fieldErrs.map(e => e.message)];
      if (allErrors.length > 0) {
        tasksWithInvalidParams.push({
          taskId: task.id,
          equipmentName: task.equipmentType?.name || 'оборудование',
          errors: allErrors,
        });
      }
    }
  }
  if (tasksWithInvalidParams.length > 0) {
    const details = tasksWithInvalidParams.map(t => `${t.equipmentName}: ${t.errors.join(', ')}`).join('; ');
    res.status(400).json({
      error: `Нельзя завершить визит: ${details}`,
      tasksWithInvalidParams,
    });
    return;
  }

  // Автопривязка заявок перед завершением
  try {
    const addressId = existing.addressId;
    const visitId = existing.id;

    // Helper: привязка заявки к визиту
    const bindRequest = async (requestId: string, sourceVisit: { contractId: string | null } | null) => {
      await prisma.visitRequest.create({ data: { visitId, importedRequestId: requestId } });
      await prisma.importedRequest.update({ where: { id: requestId }, data: { visitId } });
      if (sourceVisit?.contractId && !existing.contractId) {
        await prisma.visit.update({ where: { id: visitId }, data: { contractId: sourceVisit.contractId } });
      }
    };

    // 1. Привязка заявок ИСЖ объекта (одна заявка → много визитов — это нормально)
    // Фильтр по периоду: дата начала визита должна быть в периоде действия заявки
    const visitDate = existing.dateStart || new Date();
    const iszhRequests = await prisma.importedRequest.findMany({
      where: {
        matchedAddressId: addressId,
        equipmentType: { code: 'iszh_object' },
        // Для ИСЖ объекта не фильтруем по статусу виртуального визита
        startDate: { lte: visitDate },
        deadline: { gte: visitDate },
        NOT: { visitRequests: { some: { visitId } } },
      },
      include: { visit: true },
      orderBy: { importedAt: 'asc' },
    });

    // Защита от дубликатов: если несколько заявок с одинаковым периодом — привязываем только к первой
    const seenPeriods = new Set<string>();
    const uniqueIszh = iszhRequests.filter(r => {
      const periodKey = `${r.startDate?.toISOString()}_${r.deadline?.toISOString()}`;
      if (seenPeriods.has(periodKey)) return false;
      seenPeriods.add(periodKey);
      return true;
    });

    for (const r of uniqueIszh) {
      await bindRequest(r.id, r.visit);
    }

    // 2. Привязка заявок на конкретное оборудование (по serialNumber задач)
    // Для каждой задачи визита с serialNumber — ищем заявку с тем же serialNumber
    let nonIszhBound = 0;
    for (const task of existing.tasks) {
      const eqCode = task.equipmentType?.code;
      if (!eqCode || eqCode === 'iszh_object') continue;

      if (task.taskType === 'group_climate') {
        // Для group_climate — перебираем TaskEquipmentItem
        const items = await prisma.taskEquipmentItem.findMany({
          where: { taskId: task.id },
          include: { objectEquipment: true },
        });
        for (const item of items) {
          if (!item.objectEquipment?.serialNumber) continue;
          const matchedRequest = await prisma.importedRequest.findFirst({
            where: {
              matchedAddressId: addressId,
              equipmentTypeCode: item.objectEquipment.equipmentTypeCode,
              serialNumber: item.objectEquipment.serialNumber,
              startDate: { lte: visitDate },
              deadline: { gte: visitDate },
              visitRequests: { none: {} },
              ...(existing.contractId ? { contractId: existing.contractId } : {}),
            },
            include: { visit: true },
          });
          if (matchedRequest) {
            await bindRequest(matchedRequest.id, matchedRequest.visit);
            nonIszhBound++;
          }
        }
      } else {
        // Для individual задач — ищем по serialNumber задачи
        const taskSN = task.serialNumber || task.objectEquipment?.serialNumber;
        if (!taskSN) continue;
        const matchedRequest = await prisma.importedRequest.findFirst({
          where: {
            matchedAddressId: addressId,
            equipmentTypeCode: eqCode,
            serialNumber: taskSN,
            startDate: { lte: visitDate },
            deadline: { gte: visitDate },
            visitRequests: { none: {} },
            ...(existing.contractId ? { contractId: existing.contractId } : {}),
          },
          include: { visit: true },
        });
        if (matchedRequest) {
          await bindRequest(matchedRequest.id, matchedRequest.visit);
          nonIszhBound++;
        }
      }
    }

    if (iszhRequests.length > 0 || nonIszhBound > 0) {
      console.log(`[visit/complete] Автопривязка: ISZH=${iszhRequests.length}, не-ИСЖ=${nonIszhBound}, адрес=${addressId}`);
    }
  } catch (bindErr) {
    console.error('[visit/complete] Ошибка автопривязки заявок:', bindErr);
  }

  const now = new Date();
  const msk = new Date(now.toLocaleString('en-US', { timeZone: 'Europe/Moscow' }));
  const timeEnd = `${String(msk.getHours()).padStart(2, '0')}:${String(msk.getMinutes()).padStart(2, '0')}`;
  const visit = await prisma.visit.update({
    where: { id: req.params.id as string },
    data: { 
      status: 'completed', 
      timeEnd,
      // Снимаем блокировку редактирования при завершении визита
      editingEngineerId: null,
      editingStartedAt: null,
    },
    include: { address: true, tasks: { include: taskInclude } },
  });
  await logAudit({ userId: req.userId, action: 'complete', entityType: 'visit', entityId: visit.id, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
  res.json(visit);
});

// ─── REASSIGN ────────────────────────────────────────────────
const reassignSchema = z.object({
  newUserId: z.string().uuid(),
});

router.post('/:id/reassign', validate(reassignSchema), async (req: AuthRequest, res: Response) => {
  if (req.userRole !== 'admin' && req.userRole !== 'tm') {
    res.status(403).json({ error: 'Доступ запрещён' });
    return;
  }

  const existing = await prisma.visit.findUnique({ where: { id: req.params.id as string } });
  if (!existing) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (!(await canAccessVisit(existing.userId, req, existing.id))) { res.status(403).json({ error: 'Доступ запрещён' }); return; }

  const { newUserId } = req.body;
  const newEngineer = await prisma.user.findUnique({ where: { id: newUserId } });
  if (!newEngineer || newEngineer.role !== 'engineer') {
    res.status(400).json({ error: 'Инженер не найден' });
    return;
  }

  if (req.userRole === 'tm') {
    const engineerIds = await getTeamEngineerIds(req.userId!);
    if (!engineerIds.includes(newUserId)) {
      res.status(403).json({ error: 'Инженер не в вашей группе' });
      return;
    }
  }

  const visit = await prisma.visit.update({
    where: { id: req.params.id as string },
    data: {
      userId: newUserId,
      engineerName: newEngineer.fullName,
      assignedById: req.userId,
      assignedAt: new Date(),
      status: 'planned',
    },
    include: { address: true, user: { select: { id: true, fullName: true, email: true } } },
  });
  await logAudit({ userId: req.userId, action: 'reassign', entityType: 'visit', entityId: visit.id, newValue: { from: existing.userId, to: newUserId }, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
  res.json(visit);
});

// ─── TASKS ───────────────────────────────────────────────────
const createTaskSchema = z.object({
  taskType: z.enum(['individual', 'group_climate']).optional(),
  equipmentTypeId: z.string().uuid(),
  roomTypeId: z.string().uuid().optional().or(z.literal('')),
  roomTypeCode: z.string().optional(),
  objectEquipmentId: z.string().uuid().optional().or(z.literal('')),
  comment: z.string().optional(),
  brand: z.string().optional(),
  model: z.string().optional(),
  serialNumber: z.string().optional(),
  equipmentItemIds: z.array(z.string().uuid()).optional(),
});

router.post('/:visitId/tasks', validate(createTaskSchema), async (req: AuthRequest, res: Response) => {
  const visitId = req.params.visitId as string;
  const visit = await prisma.visit.findUnique({ where: { id: visitId } });
  if (!visit) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (!(await canAccessVisit(visit.userId, req, visit.id))) { res.status(403).json({ error: 'Доступ запрещён' }); return; }

  const data = req.body;
  if (data.roomTypeId === '') data.roomTypeId = undefined;
  if (data.objectEquipmentId === '') data.objectEquipmentId = undefined;

  // Автопривязка к оборудованию объекта, если objectEquipmentId не передан
  if (!data.objectEquipmentId && data.taskType !== 'group_climate') {
    const existingTaskEquipIds = (await prisma.task.findMany({
      where: { visitId },
      select: { objectEquipmentId: true },
    })).map(t => t.objectEquipmentId).filter((id): id is string => id !== null);

    const eqTypeCode = (await prisma.equipmentType.findUnique({
      where: { id: data.equipmentTypeId },
      select: { code: true },
    }))?.code;

    if (eqTypeCode) {
      const freeEquipment = await prisma.objectEquipment.findFirst({
        where: {
          addressId: visit.addressId,
          equipmentTypeCode: eqTypeCode,
          isActive: true,
          id: existingTaskEquipIds.length > 0 ? { notIn: existingTaskEquipIds } : undefined,
        },
        select: { id: true, roomTypeCode: true },
      });

      if (freeEquipment) {
        data.objectEquipmentId = freeEquipment.id;
        // Копируем roomTypeCode из objectEquipment, если он не передан явно
        if (!data.roomTypeCode && freeEquipment.roomTypeCode) {
          data.roomTypeCode = freeEquipment.roomTypeCode;
        }
      }
    }
  }

  // Валидация: brand, model, serialNumber не могут начинаться со спецсимволов/пробелов
  const createFieldErrors = validateTaskFields({
    brand: data.brand,
    model: data.model,
    serialNumber: data.serialNumber,
  });
  if (createFieldErrors.length > 0) {
    res.status(400).json({ error: createFieldErrors.map(e => e.message).join('; ') });
    return;
  }

  const maxOrder = await prisma.task.aggregate({ where: { visitId }, _max: { sortOrder: true } });

  const task = await prisma.task.create({
    data: {
      visitId,
      taskType: data.taskType || 'individual',
      equipmentTypeId: data.equipmentTypeId,
      roomTypeId: data.roomTypeId || null,
      roomTypeCode: data.roomTypeCode || null,
      objectEquipmentId: data.objectEquipmentId || null,
      comment: data.comment || null,
      brand: data.brand || null,
      model: data.model || null,
      serialNumber: data.serialNumber || null,
      sortOrder: (maxOrder._max?.sortOrder ?? 0) + 1,
      ...(data.taskType === 'group_climate' && data.equipmentItemIds?.length ? {
        equipmentItems: {
          create: data.equipmentItemIds.map((oeId: string, idx: number) => ({
            objectEquipmentId: oeId,
            sortOrder: idx + 1,
          })),
        },
      } : {}),
    },
    include: taskInclude,
  });

  // Синхронизация roomTypeCode в ObjectEquipment при создании задачи
  // Для group_climate задач — обновляем все единицы оборудования в группе
  if (task.taskType === 'group_climate' && data.equipmentItemIds?.length > 0 && data.roomTypeId) {
    try {
      const roomType = await prisma.roomType.findUnique({ where: { id: data.roomTypeId } });
      if (roomType) {
        await prisma.objectEquipment.updateMany({
          where: { id: { in: data.equipmentItemIds } },
          data: { roomTypeCode: roomType.code },
        });
      }
    } catch (syncError: any) {
      // Игнорируем конфликт уникальности
      if (syncError?.code !== 'P2002') {
        console.error('[task/create] Ошибка синхронизации roomTypeCode для group_climate:', syncError);
      }
    }
  }
  // Для individual задач — обновляем само оборудование
  else if (task.objectEquipmentId && data.roomTypeId) {
    try {
      const roomType = await prisma.roomType.findUnique({ where: { id: data.roomTypeId } });
      if (roomType) {
        await prisma.objectEquipment.update({
          where: { id: task.objectEquipmentId },
          data: { roomTypeCode: roomType.code },
        });
      }
    } catch (syncError: any) {
      // Игнорируем конфликт уникальности
      if (syncError?.code !== 'P2002') {
        console.error('[task/create] Ошибка синхронизации roomTypeCode для individual:', syncError);
      }
    }
  }

  // Автоматически переводим визит в "В работе" при создании задачи
  // Если визит был завершён — возвращаем в работу (добавлена новая задача)
  if (['not_started', 'planned', 'awaiting_assignment', 'completed'].includes(visit.status)) {
    await prisma.visit.update({
      where: { id: visit.id },
      data: { status: 'in_progress' },
    });
  }

  // Автопривязка заявок на конкретное оборудование по serialNumber
  // Ищем заявки на том же адресе с совпадающим serialNumber (не iszh_object),
  // которые ещё не привязаны к визиту, с проверкой периода действия
  const boundRequests: { requestId: string; externalRequestId: string }[] = [];
  try {
    const addressId = visit.addressId;
    const visitDate = visit.dateStart || new Date();

    // Получаем equipmentTypeCode для задачи
    const eqTypeCode = (await prisma.equipmentType.findUnique({
      where: { id: task.equipmentTypeId },
      select: { code: true },
    }))?.code;

    if (eqTypeCode && eqTypeCode !== 'iszh_object') {
      if (task.taskType === 'group_climate') {
        // Для group_climate — перебираем все единицы оборудования в группе
        const equipmentItems = await prisma.taskEquipmentItem.findMany({
          where: { taskId: task.id },
          include: { objectEquipment: true },
        });
        for (const item of equipmentItems) {
          if (!item.objectEquipment?.serialNumber) continue;
          const matchedRequest = await prisma.importedRequest.findFirst({
            where: {
              matchedAddressId: addressId,
              equipmentTypeCode: item.objectEquipment.equipmentTypeCode,
              serialNumber: item.objectEquipment.serialNumber,
              startDate: { lte: visitDate },
              deadline: { gte: visitDate },
              visitRequests: { none: {} },
              ...(visit.contractId ? { contractId: visit.contractId } : {}),
            },
          });
          if (matchedRequest) {
            await prisma.visitRequest.create({
              data: { visitId: visit.id, importedRequestId: matchedRequest.id },
            });
            await prisma.importedRequest.update({
              where: { id: matchedRequest.id },
              data: { visitId: visit.id },
            });
            if (matchedRequest.contractId && !visit.contractId) {
              await prisma.visit.update({
                where: { id: visit.id },
                data: { contractId: matchedRequest.contractId },
              });
              visit.contractId = matchedRequest.contractId;
            }
            await prisma.requestAssignmentLog.create({
              data: {
                importedRequestId: matchedRequest.id,
                action: 'assigned',
                engineerId: req.userId,
                performedBy: req.userId,
                reason: `Автоматически при добавлении оборудования (задача ${task.id}, SN: ${item.objectEquipment.serialNumber})`,
              },
            });
            boundRequests.push({ requestId: matchedRequest.id, externalRequestId: matchedRequest.externalRequestId });
          }
        }
      } else {
        // Для individual задач — ищем по serialNumber задачи
        const taskSN = task.serialNumber || task.objectEquipment?.serialNumber;
        if (taskSN) {
          const matchedRequest = await prisma.importedRequest.findFirst({
            where: {
              matchedAddressId: addressId,
              equipmentTypeCode: eqTypeCode,
              serialNumber: taskSN,
              startDate: { lte: visitDate },
              deadline: { gte: visitDate },
              visitRequests: { none: {} },
              ...(visit.contractId ? { contractId: visit.contractId } : {}),
            },
          });
          if (matchedRequest) {
            await prisma.visitRequest.create({
              data: { visitId: visit.id, importedRequestId: matchedRequest.id },
            });
            await prisma.importedRequest.update({
              where: { id: matchedRequest.id },
              data: { visitId: visit.id },
            });
            if (matchedRequest.contractId && !visit.contractId) {
              await prisma.visit.update({
                where: { id: visit.id },
                data: { contractId: matchedRequest.contractId },
              });
              visit.contractId = matchedRequest.contractId;
            }
            await prisma.requestAssignmentLog.create({
              data: {
                importedRequestId: matchedRequest.id,
                action: 'assigned',
                engineerId: req.userId,
                performedBy: req.userId,
                reason: `Автоматически при добавлении оборудования (задача ${task.id}, SN: ${taskSN})`,
              },
            });
            boundRequests.push({ requestId: matchedRequest.id, externalRequestId: matchedRequest.externalRequestId });
          }
        }
      }
    }
  } catch (bindErr) {
    console.error('[task/create] Ошибка автопривязки заявок:', bindErr);
  }

  await logAudit({ userId: req.userId, action: 'create', entityType: 'task', entityId: task.id, newValue: data, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
  res.status(201).json({ ...task, autoBoundRequests: boundRequests });
});

router.get('/:visitId/tasks', async (req: AuthRequest, res: Response) => {
  const visit = await prisma.visit.findUnique({ where: { id: req.params.visitId as string } });
  if (!visit) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (!(await canAccessVisit(visit.userId, req, visit.id))) { res.status(403).json({ error: 'Доступ запрещён' }); return; }

  const tasks = await prisma.task.findMany({
    where: { visitId: req.params.visitId as string },
    orderBy: { sortOrder: 'asc' },
    include: taskInclude,
  });
  res.json(tasks);
});

router.get('/:visitId/tasks/:id', async (req: AuthRequest, res: Response) => {
  const visit = await prisma.visit.findUnique({ where: { id: req.params.visitId as string } });
  if (!visit) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (!(await canAccessVisit(visit.userId, req, visit.id))) { res.status(403).json({ error: 'Доступ запрещён' }); return; }

  const task = await prisma.task.findFirst({
    where: { id: req.params.id as string, visitId: req.params.visitId as string },
    include: taskInclude,
  });
  if (!task) { res.status(404).json({ error: 'Задача не найдена' }); return; }
  res.json(task);
});

router.put('/:visitId/tasks/:id', async (req: AuthRequest, res: Response) => {
  const visit = await prisma.visit.findUnique({ where: { id: req.params.visitId as string } });
  if (!visit) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (!(await canAccessVisit(visit.userId, req, visit.id))) { res.status(403).json({ error: 'Доступ запрещён' }); return; }

  const data: Record<string, any> = {};
  if (req.body.equipmentTypeId !== undefined) data.equipmentTypeId = req.body.equipmentTypeId;
  if (req.body.roomTypeId !== undefined) data.roomTypeId = req.body.roomTypeId || null;
  if (req.body.roomTypeCode !== undefined) data.roomTypeCode = req.body.roomTypeCode;
  if (req.body.comment !== undefined) data.comment = req.body.comment;
  if (req.body.brand !== undefined) data.brand = req.body.brand;
  if (req.body.model !== undefined) data.model = req.body.model;
  if (req.body.serialNumber !== undefined) data.serialNumber = req.body.serialNumber;
  if (req.body.status !== undefined) data.status = req.body.status;
  if (req.body.parameters !== undefined) data.parameters = req.body.parameters;
  if (req.body.selectedRecommendationIds !== undefined) data.selectedRecommendationIds = req.body.selectedRecommendationIds;
  if (req.body.additionalRecommendations !== undefined) data.additionalRecommendations = req.body.additionalRecommendations;
  if (req.body.conclusion !== undefined) {
    // Валидация enum conclusion
    const validConclusions = ['ok', 'ok_with_notes', 'faulty'];
    if (req.body.conclusion !== null && !validConclusions.includes(req.body.conclusion)) {
      res.status(400).json({ error: `Недопустимое значение conclusion. Допустимые: ${validConclusions.join(', ')}` });
      return;
    }
    data.conclusion = req.body.conclusion;
  }

  // Валидация: при замечаниях/неисправности рекомендации обязательны
  if ((data.conclusion === 'ok_with_notes' || data.conclusion === 'faulty') && !data.additionalRecommendations?.trim()) {
    res.status(400).json({ error: 'При наличии замечаний укажите дополнительные рекомендации' });
    return;
  }

  // Валидация: brand, model, serialNumber не могут начинаться со спецсимволов/пробелов
  const fieldErrors = validateTaskFields({
    brand: data.brand,
    model: data.model,
    serialNumber: data.serialNumber,
  });
  if (fieldErrors.length > 0) {
    res.status(400).json({ error: fieldErrors.map(e => e.message).join('; ') });
    return;
  }

  // Нормализация и (опционально) валидация parameters
  if (data.parameters && typeof data.parameters === 'object') {
    const existingTask = await prisma.task.findUnique({
      where: { id: req.params.id as string },
      include: { equipmentType: { select: { code: true } } },
    });
    if (existingTask) {
      // Нормализация числовых значений (запятая → точка) — всегда
      data.parameters = normalizeNumericParams(data.parameters, existingTask.equipmentType.code);

      // Валидация обязательных полей — только при явном сохранении (не автосохранение)
      if (req.body.validateParams) {
        const paramErrors = validateTaskParameters(data.parameters, existingTask.equipmentType.code);
        if (paramErrors.length > 0) {
          res.status(400).json({ error: paramErrors.map(e => e.message).join('; ') });
          return;
        }
      }
    }
  }

  const task = await prisma.task.update({
    where: { id: req.params.id as string },
    data,
    include: taskInclude,
  });

  // Синхронизация с objectEquipment: если задача привязана к оборудованию,
  // обновляем brand/model/serialNumber/roomTypeCode в справочнике
  if (task.objectEquipmentId) {
    const syncData: Record<string, any> = {};
    if (data.brand !== undefined) syncData.brand = data.brand;
    if (data.model !== undefined) syncData.model = data.model;
    if (data.serialNumber !== undefined) syncData.serialNumber = data.serialNumber;
    // Также синхронизируем из parameters (для счётчиков и др.)
    if (data.parameters) {
      if (data.parameters.model) syncData.model = data.parameters.model;
      if (data.parameters.serial_number) syncData.serialNumber = data.parameters.serial_number;
    }
    // Синхронизируем roomTypeCode из roomType
    if (data.roomTypeId !== undefined) {
      const roomType = await prisma.roomType.findUnique({ where: { id: data.roomTypeId || '' } });
      if (roomType) syncData.roomTypeCode = roomType.code;
    }
    if (Object.keys(syncData).length > 0) {
      try {
        await prisma.objectEquipment.update({
          where: { id: task.objectEquipmentId },
          data: syncData,
        });
      } catch (syncError: any) {
        // Игнорируем конфликт уникальности — может возникнуть при дублирующихся serialNumber
        if (syncError?.code !== 'P2002') {
          throw syncError;
        }
      }
    }
  }
  
  // Для group_climate задач — синхронизируем roomTypeCode со всеми единицами оборудования
  if (task.taskType === 'group_climate' && data.roomTypeId) {
    const roomType = await prisma.roomType.findUnique({ where: { id: data.roomTypeId } });
    if (roomType) {
      const equipmentItems = await prisma.taskEquipmentItem.findMany({
        where: { taskId: task.id },
        select: { objectEquipmentId: true },
      });
      if (equipmentItems.length > 0) {
        try {
          await prisma.objectEquipment.updateMany({
            where: { id: { in: equipmentItems.map(ei => ei.objectEquipmentId) } },
            data: { roomTypeCode: roomType.code },
          });
        } catch (syncError: any) {
          if (syncError?.code !== 'P2002') {
            console.error('[task/update] Ошибка синхронизации roomTypeCode для group_climate:', syncError);
          }
        }
      }
    }
  }

  // Автоматически переводим визит в "В работе" при первом изменении задачи
  if (['not_started', 'planned', 'awaiting_assignment'].includes(visit.status)) {
    await prisma.visit.update({
      where: { id: visit.id },
      data: { status: 'in_progress' },
    });
  }

  await logAudit({ userId: req.userId, action: 'update', entityType: 'task', entityId: task.id, newValue: req.body, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
  res.json(task);
});

router.delete('/:visitId/tasks/:id', async (req: AuthRequest, res: Response) => {
  const visit = await prisma.visit.findUnique({ where: { id: req.params.visitId as string } });
  if (!visit) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (!(await canAccessVisit(visit.userId, req, visit.id))) { res.status(403).json({ error: 'Доступ запрещён' }); return; }

  // Получаем задачу перед удалением для проверки связей с заявками
  const taskToDelete = await prisma.task.findUnique({ where: { id: req.params.id as string } });

  // Удаляем сиротские VisitAnomaly, связанные с фото этой задачи
  await prisma.visitAnomaly.deleteMany({
    where: { photo: { taskId: req.params.id as string } },
  });

  await prisma.task.delete({ where: { id: req.params.id as string } });

  // Проверяем, нужно ли разорвать связи с заявками
  if (taskToDelete?.equipmentTypeId) {
    const remainingTasksWithSameType = await prisma.task.count({
      where: {
        visitId: req.params.visitId as string,
        equipmentTypeId: taskToDelete.equipmentTypeId,
      },
    });

    // Если нет других задач с таким же типом оборудования, разрываем связи с заявками
    if (remainingTasksWithSameType === 0) {
      const visitRequests = await prisma.visitRequest.findMany({
        where: {
          visitId: req.params.visitId as string,
          importedRequest: {
            equipmentTypeId: taskToDelete.equipmentTypeId,
          },
        },
        include: {
          importedRequest: true,
        },
      });

      if (visitRequests.length > 0) {
        // Создаём виртуальный визит для освобождённых заявок
        const virtualVisit = await prisma.visit.create({
          data: {
            addressId: visit.addressId,
            contractId: visit.contractId,
            engineerName: '',
            userId: null,
            dateStart: visit.dateStart,
            timeStart: visit.timeStart,
            season: visit.season,
            status: 'awaiting_assignment',
          },
        });

        // Удаляем связи VisitRequest
        await prisma.visitRequest.deleteMany({
          where: {
            visitId: req.params.visitId as string,
            importedRequest: {
              equipmentTypeId: taskToDelete.equipmentTypeId,
            },
          },
        });

        // Возвращаем заявки на виртуальный визит
        await prisma.importedRequest.updateMany({
          where: {
            id: { in: visitRequests.map(vr => vr.importedRequestId) },
          },
          data: { visitId: virtualVisit.id },
        });
      }
    }
  }

  const remaining = await prisma.task.findMany({ where: { visitId: req.params.visitId as string }, orderBy: { sortOrder: 'asc' } });
  for (let i = 0; i < remaining.length; i++) {
    if (remaining[i].sortOrder !== i + 1) {
      await prisma.task.update({ where: { id: remaining[i].id }, data: { sortOrder: i + 1 } });
    }
  }
  await logAudit({ userId: req.userId, action: 'delete', entityType: 'task', entityId: req.params.id as string, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
  res.json({ message: 'Задача удалена' });
});

router.post('/:visitId/tasks/:id/reset', async (req: AuthRequest, res: Response) => {
  const visit = await prisma.visit.findUnique({ where: { id: req.params.visitId as string } });
  if (!visit) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (!(await canAccessVisit(visit.userId, req, visit.id))) { res.status(403).json({ error: 'Доступ запрещён' }); return; }

  const taskId = req.params.id as string;
  const task = await prisma.task.findUnique({ where: { id: taskId } });
  if (!task) { res.status(404).json({ error: 'Задача не найдена' }); return; }

  // Сброс параметров задачи
  await prisma.task.update({
    where: { id: taskId },
    data: {
      status: 'not_started',
      parameters: Prisma.JsonNull,
      selectedRecommendationIds: [],
      additionalRecommendations: null,
      conclusion: null,
    },
  });

  // Удаление фото задачи (для индивидуальных)
  await prisma.photo.deleteMany({ where: { taskId } });

  // Для групповых задач — сброс статусов единиц и удаление их фото
  if (task.taskType === 'group_climate') {
    await prisma.taskEquipmentItem.updateMany({
      where: { taskId },
      data: { status: null },
    });
    const items = await prisma.taskEquipmentItem.findMany({ where: { taskId }, select: { id: true } });
    for (const item of items) {
      await prisma.photo.deleteMany({ where: { taskEquipmentItemId: item.id } });
    }
  }

  await logAudit({ userId: req.userId, action: 'reset', entityType: 'task', entityId: taskId, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
  const updated = await prisma.task.findUnique({ where: { id: taskId }, include: taskInclude });
  res.json(updated);
});

// ─── TASK EQUIPMENT ITEMS (групповые задачи) ────────────────
const addItemSchema = z.object({
  objectEquipmentId: z.string().uuid(),
});

router.post('/:visitId/tasks/:taskId/items', validate(addItemSchema), async (req: AuthRequest, res: Response) => {
  const visit = await prisma.visit.findUnique({ where: { id: req.params.visitId as string } });
  if (!visit) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (!(await canAccessVisit(visit.userId, req, visit.id))) { res.status(403).json({ error: 'Доступ запрещён' }); return; }

  const task = await prisma.task.findFirst({
    where: { id: req.params.taskId as string, visitId: req.params.visitId as string },
  });
  if (!task || task.taskType !== 'group_climate') {
    res.status(400).json({ error: 'Задача не является групповой' }); return;
  }

  const maxOrder = await prisma.taskEquipmentItem.aggregate({
    where: { taskId: task.id },
    _max: { sortOrder: true },
  });

  const item = await prisma.taskEquipmentItem.create({
    data: {
      taskId: task.id,
      objectEquipmentId: req.body.objectEquipmentId,
      sortOrder: (maxOrder._max?.sortOrder ?? 0) + 1,
    },
    include: { objectEquipment: true, photos: true },
  });
  await logAudit({ userId: req.userId, action: 'create', entityType: 'task_equipment_item', entityId: item.id, newValue: req.body, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
  res.status(201).json(item);
});

router.put('/:visitId/tasks/:taskId/items/:itemId', async (req: AuthRequest, res: Response) => {
  const visit = await prisma.visit.findUnique({ where: { id: req.params.visitId as string } });
  if (!visit) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (!(await canAccessVisit(visit.userId, req, visit.id))) { res.status(403).json({ error: 'Доступ запрещён' }); return; }

  const data: Record<string, any> = {};
  if (req.body.status !== undefined) data.status = req.body.status;
  if (req.body.sortOrder !== undefined) data.sortOrder = req.body.sortOrder;

  const item = await prisma.taskEquipmentItem.update({
    where: { id: req.params.itemId as string },
    data,
    include: { objectEquipment: true, photos: true },
  });
  await logAudit({ userId: req.userId, action: 'update', entityType: 'task_equipment_item', entityId: item.id, newValue: req.body, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
  res.json(item);
});

router.delete('/:visitId/tasks/:taskId/items/:itemId', async (req: AuthRequest, res: Response) => {
  const visit = await prisma.visit.findUnique({ where: { id: req.params.visitId as string } });
  if (!visit) { res.status(404).json({ error: 'Визит не найден' }); return; }
  if (!(await canAccessVisit(visit.userId, req, visit.id))) { res.status(403).json({ error: 'Доступ запрещён' }); return; }

  const itemId = req.params.itemId as string;
  // Удаляем фото единицы
  await prisma.photo.deleteMany({ where: { taskEquipmentItemId: itemId } });
  await prisma.taskEquipmentItem.delete({ where: { id: itemId } });

  // Пересчёт sortOrder
  const taskId = req.params.taskId as string;
  const remaining = await prisma.taskEquipmentItem.findMany({
    where: { taskId },
    orderBy: { sortOrder: 'asc' },
  });
  for (let i = 0; i < remaining.length; i++) {
    if (remaining[i].sortOrder !== i + 1) {
      await prisma.taskEquipmentItem.update({
        where: { id: remaining[i].id },
        data: { sortOrder: i + 1 },
      });
    }
  }
  await logAudit({ userId: req.userId, action: 'delete', entityType: 'task_equipment_item', entityId: itemId, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
  res.json({ message: 'Единица оборудования удалена' });
});

export default router;
