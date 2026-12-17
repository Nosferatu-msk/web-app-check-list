import { Router, Response } from 'express';
import { z } from 'zod';
import prisma from '../models/prisma.js';
import { authMiddleware, adminOnly, AuthRequest } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { logAudit } from '../middleware/audit.js';
import { generateSerialNumber, isMeterEquipment } from '../utils/serialNumber.js';

const router = Router();
router.use(authMiddleware);

// ─── Helpers ─────────────────────────────────────────────────

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

async function notifyAdminsAndTMs(
  addressId: string,
  type: string,
  title: string,
  message: string,
  entityType: string,
  entityId: string,
) {
  // Администраторы
  const admins = await prisma.user.findMany({
    where: { role: 'admin', isActive: true },
    select: { id: true },
  });

  // ТМ, привязанные к объекту
  const tmObjects = await prisma.tmObject.findMany({
    where: { addressId },
    select: { tmId: true },
  });

  const userIds = new Set<string>();
  admins.forEach((a) => userIds.add(a.id));
  tmObjects.forEach((tm) => userIds.add(tm.tmId));

  if (userIds.size > 0) {
    await prisma.notification.createMany({
      data: Array.from(userIds).map((userId) => ({
        userId,
        type,
        title,
        message,
        entityType,
        entityId,
      })),
    });
  }
}

// ─── CREATE PROPOSAL (engineer) ──────────────────────────────
const createProposalSchema = z.object({
  addressId: z.string().uuid(),
  equipmentTypeCode: z.string().min(1),
  roomTypeCode: z.string().default(''),
  brand: z.string().optional().or(z.literal('')),
  model: z.string().optional().or(z.literal('')),
  serialNumber: z.string().optional(),
  locationDescription: z.string().optional(),
  coolingCapacityKw: z.number().nullable().optional(),
  taskId: z.string().uuid().optional(),
  requestType: z.string().optional(), // 'new_equipment', 'room_change', 'brand_change'
  objectEquipmentId: z.string().uuid().optional(),
  newManufacturer: z.object({
    name: z.string().min(1),
    country: z.string().optional(),
  }).optional(),
  newModel: z.object({
    modelName: z.string().min(1),
    fullModelName: z.string().optional(),
  }).optional(),
});

router.post('/', validate(createProposalSchema), async (req: AuthRequest, res: Response) => {
  const { addressId, equipmentTypeCode, roomTypeCode, brand, model, serialNumber, locationDescription, coolingCapacityKw, taskId, requestType, objectEquipmentId, newManufacturer, newModel } = req.body;

  // Проверка дубликатов: если уже есть pending proposal с такими же данными, отклоняем запрос
  const existingPending = await prisma.equipmentProposal.findFirst({
    where: {
      addressId,
      equipmentTypeCode,
      status: 'pending',
      ...(serialNumber ? { serialNumber } : {}),
      ...(brand ? { brand } : {}),
      ...(model ? { model } : {}),
    },
  });

  if (existingPending) {
    return res.status(409).json({
      error: 'Такое предложение уже ожидает модерации'
    });
  }

  // Проверка существующего оборудования (глобальная уникальность serialNumber)
  // Для new_equipment — проверяем, нет ли уже оборудования с таким serialNumber
  if (requestType === 'new_equipment' || !requestType) {
    const finalSN = serialNumber?.trim() || null;
    if (finalSN) {
      const existingEquipment = await prisma.objectEquipment.findFirst({
        where: {
          equipmentTypeCode,
          serialNumber: finalSN,
        },
        include: {
          address: { select: { street: true, building: true } },
        },
      });

      if (existingEquipment) {
        const address = existingEquipment.address;
        const addressStr = address ? `${address.street}${address.building ? `, д.${address.building}` : ''}` : 'неизвестный адрес';
        return res.status(409).json({
          error: `Оборудование с серийным номером "${finalSN}" уже существует на объекте "${addressStr}". Повторное добавление невозможно.`
        });
      }
    }
  }

  // Обработка нового производителя
  if (newManufacturer) {
    const existing = await prisma.manufacturer.findFirst({
      where: { name: { equals: newManufacturer.name, mode: 'insensitive' } },
    });
    if (!existing) {
      await prisma.manufacturer.create({
        data: { name: newManufacturer.name, country: newManufacturer.country || null },
      });
    }
  }

  // Обработка новой модели
  if (newModel) {
    const manufacturer = await prisma.manufacturer.findFirst({
      where: { name: { equals: brand || newManufacturer?.name || '', mode: 'insensitive' } },
    });
    if (manufacturer) {
      const eqType = await prisma.equipmentType.findUnique({ where: { code: equipmentTypeCode } });
      if (eqType) {
        const existingModel = await prisma.model.findFirst({
          where: { equipmentTypeId: eqType.id, manufacturerId: manufacturer.id, modelName: newModel.modelName },
        });
        if (!existingModel) {
          await prisma.model.create({
            data: {
              equipmentTypeId: eqType.id,
              manufacturerId: manufacturer.id,
              modelName: newModel.modelName,
              fullModelName: newModel.fullModelName || null,
              status: 'pending',
              submittedById: req.userId,
              submittedAt: new Date(),
            },
          });
        }
      }
    }
  }

  const pendingUntil = new Date(Date.now() + THIRTY_DAYS_MS);

  // Автогенерация serialNumber для не-счётчиков, если инженер не указал
  let finalSerialNumber = serialNumber || null;
  if ((!finalSerialNumber || finalSerialNumber.trim() === '') && !isMeterEquipment(equipmentTypeCode)) {
    const generatedSN = await generateSerialNumber(addressId, equipmentTypeCode);
    if (generatedSN) {
      finalSerialNumber = generatedSN;
    }
  }

  const proposal = await prisma.equipmentProposal.create({
    data: {
      addressId,
      equipmentTypeCode,
      roomTypeCode,
      brand: brand || null,
      model: model || null,
      serialNumber: finalSerialNumber,
      locationDescription: locationDescription || null,
      coolingCapacityKw: coolingCapacityKw ?? null,
      proposedById: req.userId!,
      status: 'pending',
      requestType: requestType || 'new_equipment',
      pendingUntil,
      taskId: taskId || null,
      objectEquipmentId: objectEquipmentId || null,
    },
    include: {
      address: true,
      proposedBy: { select: { id: true, fullName: true, email: true } },
    },
  });

  await notifyAdminsAndTMs(
    addressId,
    'proposal_created',
    'Новое предложение по оборудованию',
    `Инженер добавил новое оборудование: ${brand || ''} ${model || ''}`.trim(),
    'equipment_proposal',
    proposal.id,
  );

  await logAudit({
    userId: req.userId,
    action: 'create',
    entityType: 'equipment_proposal',
    entityId: proposal.id,
    newValue: req.body,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  res.status(201).json(proposal);
});

// ─── ROOM CHANGE PROPOSAL (engineer) ─────────────────────────
const roomChangeSchema = z.object({
  objectEquipmentId: z.string().uuid(),
  newRoomTypeCode: z.string().min(1),
});

router.post('/room-change', validate(roomChangeSchema), async (req: AuthRequest, res: Response) => {
  const { objectEquipmentId, newRoomTypeCode } = req.body;

  const equipment = await prisma.objectEquipment.findUnique({
    where: { id: objectEquipmentId },
    include: { address: true },
  });

  if (!equipment || !equipment.isActive) {
    res.status(404).json({ error: 'Оборудование не найдено или неактивно' });
    return;
  }

  if (equipment.roomTypeCode === newRoomTypeCode) {
    res.status(400).json({ error: 'Оборудование уже находится в этом помещении' });
    return;
  }

  // Проверка: нет ли уже pending-proposal для этой записи
  const existingPending = await prisma.equipmentProposal.findFirst({
    where: { objectEquipmentId, status: 'pending' },
  });
  if (existingPending) {
    res.status(409).json({ error: 'Для этого оборудования уже есть ожидающий подтверждения запрос' });
    return;
  }

  const pendingUntil = new Date(Date.now() + THIRTY_DAYS_MS);

  // Транзакция: создаём proposal + обновляем equipment
  const [proposal] = await prisma.$transaction([
    prisma.equipmentProposal.create({
      data: {
        addressId: equipment.addressId,
        equipmentTypeCode: equipment.equipmentTypeCode,
        roomTypeCode: newRoomTypeCode,
        brand: equipment.brand,
        model: equipment.model,
        serialNumber: equipment.serialNumber,
        locationDescription: equipment.locationDescription,
        proposedById: req.userId!,
        status: 'pending',
        requestType: 'room_change',
        oldRoomTypeCode: equipment.roomTypeCode,
        pendingUntil,
        objectEquipmentId,
      },
      include: {
        address: true,
        proposedBy: { select: { id: true, fullName: true, email: true } },
      },
    }),
    prisma.objectEquipment.update({
      where: { id: objectEquipmentId },
      data: {
        roomTypeCode: newRoomTypeCode,
        confirmationStatus: 'pending',
        pendingUntil,
      },
    }),
  ]);

  await notifyAdminsAndTMs(
    equipment.addressId,
    'proposal_created',
    'Запрос на перенос оборудования',
    `Инженер предложил перенос оборудования: ${equipment.brand || ''} ${equipment.model || ''}`.trim(),
    'equipment_proposal',
    proposal.id,
  );

  await logAudit({
    userId: req.userId,
    action: 'create_room_change',
    entityType: 'equipment_proposal',
    entityId: proposal.id,
    newValue: { objectEquipmentId, newRoomTypeCode, oldRoomTypeCode: equipment.roomTypeCode },
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  res.status(201).json(proposal);
});

// ─── LIST MY PROPOSALS (engineer) ────────────────────────────
router.get('/my', async (req: AuthRequest, res: Response) => {
  const status = req.query.status as string;
  const where: any = { proposedById: req.userId };
  if (status) where.status = status;

  const proposals = await prisma.equipmentProposal.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    include: {
      address: true,
      proposedBy: { select: { id: true, fullName: true, email: true } },
      reviewedBy: { select: { id: true, fullName: true, email: true } },
    },
  });
  res.json(proposals);
});

// ─── UPDATE PROPOSAL (engineer, own pending) ─────────────────
const updateProposalSchema = z.object({
  roomTypeCode: z.string().min(1).optional(),
  brand: z.string().optional(),
  model: z.string().optional(),
  serialNumber: z.string().optional(),
  locationDescription: z.string().optional(),
});

router.patch('/:id', validate(updateProposalSchema), async (req: AuthRequest, res: Response) => {
  const proposal = await prisma.equipmentProposal.findUnique({
    where: { id: req.params.id as string },
  });

  if (!proposal) {
    res.status(404).json({ error: 'Предложение не найдено' });
    return;
  }

  // Проверяем права: админ может редактировать любые, инженер — только свои pending
  const isAdmin = req.userRole === 'admin';
  if (!isAdmin) {
    if (proposal.proposedById !== req.userId) {
      res.status(403).json({ error: 'Можно редактировать только свои предложения' });
      return;
    }
    if (proposal.status !== 'pending') {
      res.status(400).json({ error: 'Можно редактировать только ожидающие предложения' });
      return;
    }
  }

  // Если это room_change и изменился roomTypeCode — обновить и object_equipment
  if (proposal.requestType === 'room_change' && req.body.roomTypeCode && req.body.roomTypeCode !== proposal.roomTypeCode) {
    await prisma.objectEquipment.update({
      where: { id: proposal.objectEquipmentId! },
      data: { roomTypeCode: req.body.roomTypeCode },
    });
  }

  // Если изменился serialNumber и есть objectEquipment — обновить и его
  if (req.body.serialNumber !== undefined && req.body.serialNumber !== proposal.serialNumber && proposal.objectEquipmentId) {
    await prisma.objectEquipment.update({
      where: { id: proposal.objectEquipmentId },
      data: { serialNumber: req.body.serialNumber },
    });
  }

  // Синхронизация с задачей: если у proposal есть taskId — обновить данные в задаче
  if (proposal.taskId) {
    const taskUpdateData: any = {};
    let needsParametersUpdate = false;
    const newParameters: any = {};
    
    if (req.body.brand !== undefined && req.body.brand !== proposal.brand) {
      taskUpdateData.brand = req.body.brand;
    }
    if (req.body.model !== undefined && req.body.model !== proposal.model) {
      taskUpdateData.model = req.body.model;
      needsParametersUpdate = true;
      newParameters.model = req.body.model;
    }
    if (req.body.serialNumber !== undefined && req.body.serialNumber !== proposal.serialNumber) {
      taskUpdateData.serialNumber = req.body.serialNumber;
      needsParametersUpdate = true;
      newParameters.serial_number = req.body.serialNumber;
    }
    
    if (Object.keys(taskUpdateData).length > 0) {
      // Если нужно обновить parameters, сначала получаем текущую задачу
      if (needsParametersUpdate) {
        const currentTask = await prisma.task.findUnique({
          where: { id: proposal.taskId },
          select: { parameters: true },
        });
        
        if (currentTask && currentTask.parameters) {
          const currentParams = currentTask.parameters as any;
          taskUpdateData.parameters = {
            ...currentParams,
            ...newParameters,
          };
        }
      }
      
      await prisma.task.update({
        where: { id: proposal.taskId },
        data: taskUpdateData,
      });
    }
  }

  const updated = await prisma.equipmentProposal.update({
    where: { id: proposal.id },
    data: req.body,
    include: {
      address: true,
      proposedBy: { select: { id: true, fullName: true, email: true } },
    },
  });

  await logAudit({
    userId: req.userId,
    action: 'update',
    entityType: 'equipment_proposal',
    entityId: proposal.id,
    newValue: req.body,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  res.json(updated);
});

// ─── DELETE (CANCEL) PROPOSAL (engineer, own pending) ────────
router.delete('/:id', async (req: AuthRequest, res: Response) => {
  const proposal = await prisma.equipmentProposal.findUnique({
    where: { id: req.params.id as string },
  });

  if (!proposal) {
    res.status(404).json({ error: 'Предложение не найдено' });
    return;
  }
  if (proposal.proposedById !== req.userId) {
    res.status(403).json({ error: 'Можно отменять только свои предложения' });
    return;
  }
  if (proposal.status !== 'pending') {
    res.status(400).json({ error: 'Можно отменять только ожидающие предложения' });
    return;
  }

  // Откат для room_change
  if (proposal.requestType === 'room_change' && proposal.objectEquipmentId) {
    await prisma.objectEquipment.update({
      where: { id: proposal.objectEquipmentId },
      data: {
        roomTypeCode: proposal.oldRoomTypeCode,
        confirmationStatus: 'confirmed',
        pendingUntil: null,
      },
    });
  }

  // Деактивация для new_equipment
  if (proposal.requestType === 'new_equipment' && proposal.objectEquipmentId) {
    await prisma.objectEquipment.update({
      where: { id: proposal.objectEquipmentId },
      data: {
        isActive: false,
        confirmationStatus: 'confirmed',
        pendingUntil: null,
      },
    });
  }

  // Помечаем как rejected (не удаляем физически)
  const updated = await prisma.equipmentProposal.update({
    where: { id: proposal.id },
    data: {
      status: 'rejected',
      reviewedById: req.userId,
      reviewedAt: new Date(),
      rejectionReason: 'Отменено инженером',
    },
  });

  await logAudit({
    userId: req.userId,
    action: 'cancel',
    entityType: 'equipment_proposal',
    entityId: proposal.id,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  res.json(updated);
});

// ─── LIST PROPOSALS (admin) ──────────────────────────────────
router.get('/admin', adminOnly, async (req: AuthRequest, res: Response) => {
  const status = req.query.status as string;
  const requestType = req.query.request_type as string;
  const addressId = req.query.address_id as string;
  const engineerId = req.query.engineer_id as string;
  const expiringSoon = req.query.expiring_soon === 'true';

  const where: any = {};
  if (status) where.status = status;
  if (requestType) where.requestType = requestType;
  if (addressId) where.addressId = addressId;
  if (engineerId) where.proposedById = engineerId;
  if (expiringSoon) {
    const threeDaysFromNow = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    where.pendingUntil = { lte: threeDaysFromNow, gt: new Date() };
    where.status = 'pending';
  }

  const proposals = await prisma.equipmentProposal.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    include: {
      address: true,
      proposedBy: { select: { id: true, fullName: true, email: true } },
      reviewedBy: { select: { id: true, fullName: true, email: true } },
      objectEquipment: true,
    },
  });

  // Получаем типы оборудования для маппинга кодов в названия
  const equipmentTypes = await prisma.equipmentType.findMany({
    select: { code: true, name: true },
  });
  const eqTypeMap = new Map(equipmentTypes.map(et => [et.code, et.name]));

  // Добавляем название типа оборудования в каждое предложение
  const proposalsWithTypeName = proposals.map(p => ({
    ...p,
    equipmentTypeName: eqTypeMap.get(p.equipmentTypeCode) || p.equipmentTypeCode,
  }));

  // Подсчёт summary
  const pendingCount = await prisma.equipmentProposal.count({ where: { status: 'pending' } });
  const threeDays = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
  const expiringSoonCount = await prisma.equipmentProposal.count({
    where: {
      status: 'pending',
      pendingUntil: { lte: threeDays, gt: new Date() },
    },
  });

  res.json({
    data: proposalsWithTypeName,
    summary: {
      total: proposals.length,
      pending: pendingCount,
      expiringSoon: expiringSoonCount,
    },
  });
});

// ─── APPROVE PROPOSAL (admin) ────────────────────────────────
router.put('/admin/:id/approve', adminOnly, async (req: AuthRequest, res: Response) => {
  const proposal = await prisma.equipmentProposal.findUnique({
    where: { id: req.params.id as string },
  });
  if (!proposal) {
    res.status(404).json({ error: 'Предложение не найдено' });
    return;
  }
  if (proposal.status !== 'pending') {
    res.status(400).json({ error: 'Предложение уже рассмотрено' });
    return;
  }

  if (proposal.requestType === 'room_change') {
    // Подтверждаем перенос и гарантируем, что roomTypeCode совпадает с proposal
    if (proposal.objectEquipmentId) {
      await prisma.objectEquipment.update({
        where: { id: proposal.objectEquipmentId },
        data: {
          roomTypeCode: proposal.roomTypeCode,
          confirmationStatus: 'confirmed',
          pendingUntil: null,
          roomConfirmedAt: new Date(),
          roomConfirmedBy: req.userId,
        },
      });
    }
  } else if (proposal.requestType === 'brand_change') {
    // Изменение brand/model/serialNumber — обновляем object_equipment и task
    if (proposal.objectEquipmentId) {
      await prisma.objectEquipment.update({
        where: { id: proposal.objectEquipmentId },
        data: {
          brand: proposal.brand,
          model: proposal.model,
          serialNumber: proposal.serialNumber,
          confirmationStatus: 'confirmed',
          pendingUntil: null,
        },
      });
    }
    // Синхронизируем с задачей
    if (proposal.taskId) {
      await prisma.task.update({
        where: { id: proposal.taskId },
        data: {
          brand: proposal.brand,
          model: proposal.model,
          serialNumber: proposal.serialNumber,
        },
      });
    }
  } else {
    // new_equipment — создаём object_equipment
    let serialNumber = proposal.serialNumber;

    // Валидация serialNumber для счётчиков
    if (isMeterEquipment(proposal.equipmentTypeCode)) {
      if (!serialNumber || serialNumber.trim() === '') {
        return res.status(400).json({ error: 'Серийный номер обязателен для приборов учёта' });
      }
    } else if (!serialNumber || serialNumber.trim() === '') {
      // Автогенерация serialNumber для не-счётчиков
      const generatedSN = await generateSerialNumber(proposal.addressId, proposal.equipmentTypeCode);
      if (generatedSN) {
        serialNumber = generatedSN;
      }
    }

    let created;
    try {
      created = await prisma.objectEquipment.create({
        data: {
          addressId: proposal.addressId,
          equipmentTypeCode: proposal.equipmentTypeCode,
          roomTypeCode: proposal.roomTypeCode,
          brand: proposal.brand,
          model: proposal.model,
          serialNumber,
          locationDescription: proposal.locationDescription,
          coolingCapacityKw: proposal.coolingCapacityKw,
          confirmationStatus: 'confirmed',
          createdBy: proposal.proposedById,
        },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        // Оборудование с таким serialNumber уже существует (глобальная уникальность)
        // Ищем по equipmentTypeCode + serialNumber (без addressId)
        created = await prisma.objectEquipment.findFirst({
          where: {
            equipmentTypeCode: proposal.equipmentTypeCode,
            serialNumber,
          },
        });
        if (!created) {
          // Не нашли существующее — возвращаем понятную ошибку
          return res.status(400).json({ 
            error: `Оборудование с серийным номером "${serialNumber}" уже существует для типа "${proposal.equipmentTypeCode}". Проверьте данные или отклоните предложение.` 
          });
        }
        // Обновляем существующую запись данными из proposal
        await prisma.objectEquipment.update({
          where: { id: created.id },
          data: {
            confirmationStatus: 'confirmed',
            ...(proposal.roomTypeCode ? { roomTypeCode: proposal.roomTypeCode } : {}),
            ...(proposal.brand ? { brand: proposal.brand } : {}),
            ...(proposal.model ? { model: proposal.model } : {}),
            ...(proposal.locationDescription ? { locationDescription: proposal.locationDescription } : {}),
          },
        });
      } else {
        throw err;
      }
    }

    // Связываем proposal с equipment
    await prisma.equipmentProposal.update({
      where: { id: proposal.id },
      data: { objectEquipmentId: created.id },
    });

    // Привязываем задачу к equipment
    // Сначала ищем задачу по прямому taskId (самый надёжный способ)
    let matchingTask = proposal.taskId
      ? await prisma.task.findUnique({ where: { id: proposal.taskId } })
      : null;
    
    // Если не нашли по taskId, ищем по другим критериям
    if (!matchingTask) {
      matchingTask = await prisma.task.findFirst({
        where: {
          visit: { addressId: proposal.addressId },
          equipmentType: { code: proposal.equipmentTypeCode },
          objectEquipmentId: null,
          OR: [
            ...(proposal.brand ? [{ brand: proposal.brand }] : []),
            ...(proposal.model ? [{ model: proposal.model }] : []),
            ...(proposal.serialNumber ? [{ serialNumber: proposal.serialNumber }] : []),
            ...(proposal.model ? [{ parameters: { path: ['model'], equals: proposal.model } }] : []),
          ],
        },
      });
    }
    
    // Обновляем задачу данными из proposal (отмодерированными данными)
    if (matchingTask) {
      await prisma.task.update({
        where: { id: matchingTask.id },
        data: {
          objectEquipmentId: created.id,
          // Синхронизируем brand/model/serialNumber из proposal (данные после модерации)
          brand: proposal.brand || null,
          model: proposal.model || null,
          serialNumber: serialNumber || null,
        },
      });
    }
  }

  const updated = await prisma.equipmentProposal.update({
    where: { id: proposal.id },
    data: {
      status: 'approved',
      reviewedById: req.userId,
      reviewedAt: new Date(),
    },
    include: {
      address: true,
      proposedBy: { select: { id: true, fullName: true, email: true } },
      reviewedBy: { select: { id: true, fullName: true, email: true } },
    },
  });

  // Уведомление инженеру
  await prisma.notification.create({
    data: {
      userId: proposal.proposedById,
      type: 'proposal_approved',
      title: 'Предложение подтверждено',
      message: `Ваше предложение по оборудованию подтверждено администратором`,
      entityType: 'equipment_proposal',
      entityId: proposal.id,
    },
  });

  await logAudit({
    userId: req.userId,
    action: 'approve',
    entityType: 'equipment_proposal',
    entityId: proposal.id,
    newValue: { proposalId: proposal.id },
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  res.json(updated);
});

// ─── REJECT PROPOSAL (admin) ─────────────────────────────────
const rejectSchema = z.object({
  reason: z.string().optional(),
});

router.put('/admin/:id/reject', validate(rejectSchema), adminOnly, async (req: AuthRequest, res: Response) => {
  const proposal = await prisma.equipmentProposal.findUnique({
    where: { id: req.params.id as string },
  });
  if (!proposal) {
    res.status(404).json({ error: 'Предложение не найдено' });
    return;
  }
  if (proposal.status !== 'pending') {
    res.status(400).json({ error: 'Предложение уже рассмотрено' });
    return;
  }

  const reason = req.body.reason || null;

  // Откат для room_change
  if (proposal.requestType === 'room_change' && proposal.objectEquipmentId) {
    await prisma.objectEquipment.update({
      where: { id: proposal.objectEquipmentId },
      data: {
        roomTypeCode: proposal.oldRoomTypeCode,
        confirmationStatus: 'confirmed',
        pendingUntil: null,
      },
    });
  }

  // Деактивация для new_equipment
  if (proposal.requestType === 'new_equipment' && proposal.objectEquipmentId) {
    await prisma.objectEquipment.update({
      where: { id: proposal.objectEquipmentId },
      data: {
        isActive: false,
        confirmationStatus: 'confirmed',
        pendingUntil: null,
      },
    });
  }

  const updated = await prisma.equipmentProposal.update({
    where: { id: proposal.id },
    data: {
      status: 'rejected',
      reviewedById: req.userId,
      reviewedAt: new Date(),
      rejectionReason: reason,
    },
    include: {
      address: true,
      proposedBy: { select: { id: true, fullName: true, email: true } },
      reviewedBy: { select: { id: true, fullName: true, email: true } },
    },
  });

  // Уведомление инженеру
  await prisma.notification.create({
    data: {
      userId: proposal.proposedById,
      type: 'proposal_rejected',
      title: 'Предложение отклонено',
      message: reason
        ? `Ваше предложение отклонено. Причина: ${reason}`
        : 'Ваше предложение по оборудованию отклонено администратором',
      entityType: 'equipment_proposal',
      entityId: proposal.id,
    },
  });

  await logAudit({
    userId: req.userId,
    action: 'reject',
    entityType: 'equipment_proposal',
    entityId: proposal.id,
    newValue: { proposalId: proposal.id, reason },
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  res.json(updated);
});

// ─── BATCH ACTIONS (admin) ───────────────────────────────────
const batchSchema = z.object({
  ids: z.array(z.string().uuid()).min(1),
  action: z.enum(['approve', 'reject']),
  reason: z.string().optional(),
});

router.put('/admin/batch', validate(batchSchema), adminOnly, async (req: AuthRequest, res: Response) => {
  const { ids, action, reason } = req.body;
  const results = { approved: 0, rejected: 0, errors: [] as { id: string; message: string }[] };

  for (const id of ids) {
    try {
      const proposal = await prisma.equipmentProposal.findUnique({ where: { id } });
      if (!proposal || proposal.status !== 'pending') {
        results.errors.push({ id, message: 'Предложение не найдено или уже рассмотрено' });
        continue;
      }

      if (action === 'approve') {
        if (proposal.requestType === 'room_change' && proposal.objectEquipmentId) {
          await prisma.objectEquipment.update({
            where: { id: proposal.objectEquipmentId },
            data: {
              roomTypeCode: proposal.roomTypeCode,
              confirmationStatus: 'confirmed',
              pendingUntil: null,
              roomConfirmedAt: new Date(),
              roomConfirmedBy: req.userId,
            },
          });
        } else {
          let serialNumber = proposal.serialNumber;

          // Валидация serialNumber для счётчиков
          if (isMeterEquipment(proposal.equipmentTypeCode)) {
            if (!serialNumber || serialNumber.trim() === '') {
              return res.status(400).json({ error: 'Серийный номер обязателен для приборов учёта' });
            }
          } else if (!serialNumber || serialNumber.trim() === '') {
            // Автогенерация serialNumber для не-счётчиков
            const generatedSN = await generateSerialNumber(proposal.addressId, proposal.equipmentTypeCode);
            if (generatedSN) {
              serialNumber = generatedSN;
            }
          }

          let created;
          try {
            created = await prisma.objectEquipment.create({
              data: {
                addressId: proposal.addressId,
                equipmentTypeCode: proposal.equipmentTypeCode,
                roomTypeCode: proposal.roomTypeCode,
                brand: proposal.brand,
                model: proposal.model,
                serialNumber,
                locationDescription: proposal.locationDescription,
                coolingCapacityKw: proposal.coolingCapacityKw,
                confirmationStatus: 'confirmed',
                createdBy: proposal.proposedById,
              },
            });
          } catch (eqErr: any) {
            if (eqErr?.code === 'P2002') {
              created = await prisma.objectEquipment.findFirst({
                where: {
                  addressId: proposal.addressId,
                  equipmentTypeCode: proposal.equipmentTypeCode,
                  serialNumber,
                },
              });
              if (!created) throw eqErr;
              await prisma.objectEquipment.update({
                where: { id: created.id },
                data: {
                  confirmationStatus: 'confirmed',
                  ...(proposal.roomTypeCode ? { roomTypeCode: proposal.roomTypeCode } : {}),
                  ...(proposal.brand ? { brand: proposal.brand } : {}),
                  ...(proposal.model ? { model: proposal.model } : {}),
                  ...(proposal.locationDescription ? { locationDescription: proposal.locationDescription } : {}),
                },
              });
            } else {
              throw eqErr;
            }
          }
          await prisma.equipmentProposal.update({
            where: { id },
            data: { objectEquipmentId: created.id },
          });
          let matchingTask = proposal.taskId
            ? await prisma.task.findFirst({ where: { id: proposal.taskId, objectEquipmentId: null } })
            : null;
          if (!matchingTask) {
            matchingTask = await prisma.task.findFirst({
              where: {
                visit: { addressId: proposal.addressId },
                equipmentType: { code: proposal.equipmentTypeCode },
                objectEquipmentId: null,
                OR: [
                  ...(proposal.brand ? [{ brand: proposal.brand }] : []),
                  ...(proposal.model ? [{ model: proposal.model }] : []),
                  ...(proposal.serialNumber ? [{ serialNumber: proposal.serialNumber }] : []),
                  ...(proposal.model ? [{ parameters: { path: ['model'], equals: proposal.model } }] : []),
                ],
              },
            });
          }
          if (matchingTask) {
            await prisma.task.update({
              where: { id: matchingTask.id },
              data: {
                objectEquipmentId: created.id,
                ...(proposal.brand ? { brand: proposal.brand } : {}),
                ...(proposal.model ? { model: proposal.model } : {}),
                ...(serialNumber ? { serialNumber } : {}),
              },
            });
          }
        }

        await prisma.equipmentProposal.update({
          where: { id },
          data: { status: 'approved', reviewedById: req.userId, reviewedAt: new Date() },
        });

        await prisma.notification.create({
          data: {
            userId: proposal.proposedById,
            type: 'proposal_approved',
            title: 'Предложение подтверждено',
            message: 'Ваше предложение по оборудованию подтверждено администратором',
            entityType: 'equipment_proposal',
            entityId: id,
          },
        });

        results.approved++;
      } else {
        if (proposal.requestType === 'room_change' && proposal.objectEquipmentId) {
          await prisma.objectEquipment.update({
            where: { id: proposal.objectEquipmentId },
            data: {
              roomTypeCode: proposal.oldRoomTypeCode,
              confirmationStatus: 'confirmed',
              pendingUntil: null,
            },
          });
        }

        if (proposal.requestType === 'new_equipment' && proposal.objectEquipmentId) {
          await prisma.objectEquipment.update({
            where: { id: proposal.objectEquipmentId },
            data: { isActive: false, confirmationStatus: 'confirmed', pendingUntil: null },
          });
        }

        await prisma.equipmentProposal.update({
          where: { id },
          data: {
            status: 'rejected',
            reviewedById: req.userId,
            reviewedAt: new Date(),
            rejectionReason: reason || null,
          },
        });

        await prisma.notification.create({
          data: {
            userId: proposal.proposedById,
            type: 'proposal_rejected',
            title: 'Предложение отклонено',
            message: reason
              ? `Ваше предложение отклонено. Причина: ${reason}`
              : 'Ваше предложение по оборудованию отклонено администратором',
            entityType: 'equipment_proposal',
            entityId: id,
          },
        });

        results.rejected++;
      }
    } catch (err) {
      results.errors.push({ id, message: err instanceof Error ? err.message : 'Неизвестная ошибка' });
    }
  }

  await logAudit({
    userId: req.userId,
    action: `batch_${action}`,
    entityType: 'equipment_proposal',
    newValue: { ids, action, results },
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  res.json(results);
});

// ─── GET METER PHOTOS (admin) ────────────────────────────────
// Получить фото для прибора учёта по proposal ID
router.get('/:id/meter-photos', adminOnly, async (req: AuthRequest, res: Response) => {
  const proposal = await prisma.equipmentProposal.findUnique({
    where: { id: req.params.id as string },
    include: { objectEquipment: true },
  });

  if (!proposal) {
    res.status(404).json({ error: 'Предложение не найдено' });
    return;
  }

  // Проверяем, что это прибор учёта
  if (!isMeterEquipment(proposal.equipmentTypeCode)) {
    res.status(400).json({ error: 'Фото доступны только для приборов учёта' });
    return;
  }

  // Если есть taskId — ищем фото напрямую по задаче
  if (proposal.taskId) {
    const photos = await prisma.photo.findMany({
      where: { taskId: proposal.taskId },
      orderBy: { createdAt: 'desc' },
    });
    res.json(photos);
    return;
  }

  // Если есть objectEquipmentId — ищем фото через TaskEquipmentItem
  if (proposal.objectEquipmentId) {
    const taskItems = await prisma.taskEquipmentItem.findMany({
      where: { objectEquipmentId: proposal.objectEquipmentId },
      select: { id: true },
    });

    const taskItemIds = taskItems.map(ti => ti.id);

    if (taskItemIds.length > 0) {
      const photos = await prisma.photo.findMany({
        where: { taskEquipmentItemId: { in: taskItemIds } },
        orderBy: { createdAt: 'desc' },
      });

      res.json(photos);
      return;
    }
  }

  // Fallback для старых proposals без taskId — ищем задачи без привязки к оборудованию
  const equipmentType = await prisma.equipmentType.findUnique({
    where: { code: proposal.equipmentTypeCode },
    select: { id: true },
  });

  if (equipmentType) {
    const tasks = await prisma.task.findMany({
      where: {
        visit: { addressId: proposal.addressId },
        equipmentTypeId: equipmentType.id,
        objectEquipmentId: null,
      },
      select: { id: true },
    });

    const taskIds = tasks.map(t => t.id);

    if (taskIds.length > 0) {
      const photos = await prisma.photo.findMany({
        where: { taskId: { in: taskIds } },
        orderBy: { createdAt: 'desc' },
      });

      res.json(photos);
      return;
    }
  }

  res.json([]);
});

export default router;
