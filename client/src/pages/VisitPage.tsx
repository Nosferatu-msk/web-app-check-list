import { useEffect, useState, useCallback } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { Form, Input, InputNumber, Select, Button, Table, Modal, Tag, Space, App, Popconfirm, DatePicker, TimePicker, Spin, Checkbox, Tabs, Segmented, List, Empty, AutoComplete, Dropdown, Steps, Card, Alert } from 'antd';
import { PlusOutlined, DeleteOutlined, ArrowLeftOutlined, CheckOutlined, SaveOutlined, EllipsisOutlined, CheckCircleOutlined, SyncOutlined, ClockCircleOutlined, CameraOutlined, EditOutlined, PictureOutlined, EnvironmentOutlined, HomeOutlined, WarningOutlined, SendOutlined, HourglassOutlined, ExclamationCircleOutlined, CopyOutlined } from '@ant-design/icons';
import { api, isOffline } from '../api/client';
import { useAuthStore } from '../store/authStore';
import { useAutoSave } from '../hooks/useAutoSave';
import { useIsMobile } from '../hooks/useIsMobile';
import { REQUIRED_PARAMS_CONFIG } from '@shared/types/params';
import TorchButton from '../components/TorchButton';
import NotificationBell from '../components/NotificationBell';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import 'dayjs/locale/ru';

dayjs.extend(relativeTime);
dayjs.locale('ru');

const STATUS_MAP: Record<string, { color: string; label: string }> = {
  not_started: { color: 'default', label: 'Не начато' },
  in_progress: { color: 'processing', label: 'В работе' },
  completed: { color: 'success', label: 'Выполнено' },
};

// ─── Антифрод: валидация полей оборудования ─────────────────

const PLACEHOLDER_WORDS = [
  'нет', 'нет данных', 'неизвестно', 'не заполнено', 'отсутствует',
  'нет информации', 'н/д',
  'n/a', 'null', 'none', 'unknown', 'no data', 'not filled',
];

const PLACEHOLDER_PATTERNS = [/^\.+$/, /^-+$/, /^_+$/, /^\/+$/, /^\\+$/];

const containsPlaceholder = (value: string): boolean => {
  const str = value.trim();
  if (!str) return false;
  if (PLACEHOLDER_PATTERNS.some(p => p.test(str))) return true;
  const normalized = str.toLowerCase().replace(/[_\s-]+/g, ' ');
  return PLACEHOLDER_WORDS.some(word => normalized.includes(word));
};

const getEquipmentFieldError = (value: string, fieldLabel: string): string | null => {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (containsPlaceholder(trimmed)) {
    return `${fieldLabel}: указан некорректный ответ`;
  }
  return null;
};

const getModelError = (value: string): string | null => {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (containsPlaceholder(trimmed)) {
    return 'Модель: указан некорректный ответ';
  }
  const hasLetter = /\p{L}/u.test(trimmed);
  if (!hasLetter) {
    return 'Модель должна содержать буквы (например, Меркурий 230, SC-125A)';
  }
  return null;
};

function determineSeason(date: dayjs.Dayjs): string {
  const m = date.month() + 1;
  return (m >= 4 && m <= 9) ? 'summer' : 'winter';
}

export default function VisitPage() {
  const { message } = App.useApp();
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuthStore();
  const isMobile = useIsMobile();
  const isNew = !id || id === 'new';
  const [form] = Form.useForm();
  const [visit, setVisit] = useState<any>(null);
  const [tasks, setTasks] = useState<any[]>([]);
  const [loading, setLoading] = useState(!isNew);
  const [equipmentTypes, setEquipmentTypes] = useState<any[]>([]);
  const [roomTypes, setRoomTypes] = useState<any[]>([]);
  const [addressOptions, setAddressOptions] = useState<any[]>([]);
  const [saving, setSaving] = useState(false);
  const [eqTypeMap, setEqTypeMap] = useState<Map<string, any>>(new Map());
  const [rmTypeMap, setRmTypeMap] = useState<Map<string, any>>(new Map());
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [addModalTab, setAddModalTab] = useState<string>('room');
  const [equipmentRooms, setEquipmentRooms] = useState<any[]>([]);
  const [roomsLoading, setRoomsLoading] = useState(false);
  const [selectedRoom, setSelectedRoom] = useState<string | null>(null);
  const [roomEquipment, setRoomEquipment] = useState<any[]>([]);
  const [roomEquipLoading, setRoomEquipLoading] = useState(false);
  const [selectedRoomEquipIds, setSelectedRoomEquipIds] = useState<string[]>([]);
  const [addingEquipment, setAddingEquipment] = useState(false);
  const [proposeEquipment, setProposeEquipment] = useState(true);
  const [newTaskForm] = Form.useForm();
  const [mfrOptions, setMfrOptions] = useState<{ value: string; label: string }[]>([]);
  const [modelOptions, setModelOptions] = useState<{ value: string; label: string }[]>([]);
  const [otherRoomsEquipment, setOtherRoomsEquipment] = useState<any[]>([]);
  const [otherRoomsLoading, setOtherRoomsLoading] = useState(false);
  const [transferringId, setTransferringId] = useState<string | null>(null);
  const [newRoomMode, setNewRoomMode] = useState(false);
  const [newRoomTypeCode, setNewRoomTypeCode] = useState<string | null>(null);
  const [newRoomObjectEquipment, setNewRoomObjectEquipment] = useState<any[]>([]);
  const [newRoomSelectedEquipIds, setNewRoomSelectedEquipIds] = useState<string[]>([]);
  const [newRoomTransferring, setNewRoomTransferring] = useState(false);
  const [tmEngineers, setTmEngineers] = useState<any[]>([]);
  const [selectedEngineerId, setSelectedEngineerId] = useState<string | null>(null);

  const handleAutoSave = useCallback(async () => {
    if (isNew) return;
    const values = form.getFieldsValue(true);
    if (!values.addressId) return;
    await api.updateVisit(id!, {
      addressId: values.addressId,
      engineerName: values.engineerName,
      dateStart: values.dateStart ? values.dateStart.format('YYYY-MM-DD') : dayjs().format('YYYY-MM-DD'),
      timeStart: values.timeStart ? values.timeStart.format('HH:mm') : dayjs().format('HH:mm'),
      season: values.season,
    });
  }, [isNew, id, form]);

  const {
    isSaving: autoSaving,
    lastSavedAt,
    markDirty: markAutoSaveDirty,
    resetDirty: resetAutoSave,
  } = useAutoSave(handleAutoSave, {
    enabled: !isNew && !loading,
    isSubmitting: saving,
  });

  useEffect(() => {
    Promise.all([api.getEquipmentTypes(), api.getRoomTypes()]).then(([eq, rt]) => {
      // Фильтрация типов оборудования по специализации инженера
      let filtered = eq;
      if (user?.role === 'engineer') {
        filtered = eq.filter((e: any) => {
          if (!e.specializationReq) return true; // без специализации — показывать всем
          return user[`specialization${e.specializationReq.charAt(0).toUpperCase() + e.specializationReq.slice(1)}` as keyof typeof user] === true;
        });
      }
      setEquipmentTypes(filtered);
      setRoomTypes(rt);
      setEqTypeMap(new Map(eq.map((e: any) => [e.code, e])));
      setRmTypeMap(new Map(rt.map((r: any) => [r.code, r])));
    });
    if (!isNew && id) {
      api.getVisit(id).then(async v => {
        // Автоматически переводим визит в "В работе" при первом посещении инженером
        if (user?.role === 'engineer' && ['planned', 'not_started', 'awaiting_assignment'].includes(v.status)) {
          await api.updateVisit(id, { status: 'in_progress' });
          v.status = 'in_progress';
        }
        setVisit(v);
        setTasks(v.tasks || []);
        form.setFieldsValue({
          addressId: v.addressId,
          addressSearch: v.address?.fullAddress || '',
          engineerName: user?.role === 'engineer' ? (user?.fullName || v.engineerName) : v.engineerName,
          dateStart: dayjs(v.dateStart),
          timeStart: dayjs(v.timeStart, 'HH:mm'),
          season: v.season,
        });
        resetAutoSave();
        setLoading(false);
        
        // Показываем предупреждения для инженера
        if (user?.role === 'engineer') {
          if (v.canEdit === false) {
            // Визит нельзя редактировать
            Modal.warning({
              title: 'Редактирование запрещено',
              content: v.canEditReason || 'Вы не можете редактировать этот визит',
              icon: <ExclamationCircleOutlined />,
            });
          } else if (v.isOwnVisit === false && v.canEdit === true) {
            // Визит коллеги, но можно редактировать
            Modal.info({
              title: 'Визит коллеги',
              content: `Вы редактируете визит инженера ${v.user?.fullName || 'другого инженера'}. Будьте внимательны при внесении изменений.`,
              icon: <ExclamationCircleOutlined />,
            });
          }
        }
      }).catch(err => {
        setLoading(false);
        message.error(err.message || 'Не удалось загрузить визит');
        navigate('/requests');
      });
    } else {
      const now = dayjs();
      // Загрузка инженеров для ТМ
      if (user?.role === 'tm') {
        api.getEngineers().then(engineers => {
          setTmEngineers(engineers || []);
        }).catch(() => {});
      }
      form.setFieldsValue({
        dateStart: now,
        timeStart: now,
        season: determineSeason(now),
        engineerName: user?.role === 'engineer'
          ? (user?.fullName || '')
          : (localStorage.getItem('lastEngineerName') || user?.fullName || ''),
      });
      setLoading(false);
    }
  }, [id]);

  // Перезагрузка задач при возвращении из задачи (после сохранения)
  useEffect(() => {
    if (!isNew && id && visit && (location.state as any)?.refreshTasks) {
      api.getVisit(id).then(v => {
        setTasks(v.tasks || []);
      });
      // Очищаем флаг, чтобы не перезагружать при каждом рендере
      navigate(location.pathname, { replace: true, state: {} });
    }
  }, [id, isNew, visit, location.state, location.pathname, navigate]);

  const searchAddresses = async (q: string) => {
    if (q.length >= 2) {
      try {
        // Retry-логика для нестабильного мобильного интернета
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const results = await api.searchAddresses(q);
            setAddressOptions(results);
            return;
          } catch (err: any) {
            // Если это сетевая ошибка (status 0), пробуем ещё раз
            if (err.status === 0 && attempt === 0) {
              await new Promise(resolve => setTimeout(resolve, 1000)); // Ждём 1 секунду
              continue;
            }
            throw err;
          }
        }
      } catch (err: any) {
        // Показываем понятное сообщение пользователю
        const errorMessage = err.status === 0 
          ? 'Нет соединения с сервером. Проверьте интернет-подключение и попробуйте снова.'
          : err.message || 'Ошибка поиска адресов';
        message.error(errorMessage);
        setAddressOptions([]);
      }
    }
  };

  // Установка адреса (автопривязка происходит автоматически при создании визита)
  const handleAddressSelect = (addressId: string) => {
    form.setFieldValue('addressId', addressId);
  };

  const handleDateChange = (date: dayjs.Dayjs | null) => {
    if (date) {
      form.setFieldValue('season', determineSeason(date));
    }
  };

  const handleSave = async () => {
    try {
      const values = await form.validateFields();
      setSaving(true);
      const data: any = {
        addressId: values.addressId,
        engineerName: values.engineerName,
        dateStart: values.dateStart.format('YYYY-MM-DD'),
        timeStart: values.timeStart ? values.timeStart.format('HH:mm') : dayjs().format('HH:mm'),
        season: values.season,
      };

      // ТМ передаёт userId выбранного инженера
      if (user?.role === 'tm' && selectedEngineerId) {
        data.userId = selectedEngineerId;
      }

      // Автопривязка заявок для нового визита
      if (isNew) {
        data.autoAssignRequests = true;
      }

      localStorage.setItem('lastEngineerName', values.engineerName);

      if (isNew) {
        const v = isOffline() ? await api.createVisitOffline(data) : await api.createVisit(data);

        // Сервер вернул существующий визит (дубликат по адресу)
        if (v.existingVisit) {
          message.info('У вас уже есть активный визит по этому адресу. Перенаправляем...');
          navigate(`/visit/${v.id}`, { replace: true });
          return;
        }

        setVisit(v);

        // Показываем уведомление о назначенных заявках
        if (v.autoAssignedRequests?.length > 0) {
          message.success(`Визит создан. Привязано заявок: ${v.autoAssignedRequests.length}`);
        } else {
          message.success(isOffline() ? 'Визит сохранён локально' : 'Визит создан');
        }

        navigate(`/visit/${v.id}`, { replace: true });
      } else {
        const v = await api.updateVisit(id!, data);
        setVisit(v);
        resetAutoSave();
        message.success('Сохранено');
      }
    } catch (err: any) {
      if (err.errorFields) return;
      message.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  const loadEquipmentRooms = useCallback(async (visitId: string, addressId: string) => {
    setRoomsLoading(true);
    try {
      const rooms = await api.getEquipmentRooms(addressId, { exclude_visit_id: visitId });
      setEquipmentRooms(rooms);
    } catch { /* ignore */ }
    setRoomsLoading(false);
  }, []);

  // Фильтрация оборудования по специализации инженера
  const filterBySpec = useCallback((eq: any[]) => {
    if (user?.role !== 'engineer') return eq;
    return eq.filter((e: any) => {
      const specReq = e.equipmentType?.specializationReq;
      if (!specReq) return true;
      const key = `specialization${specReq.charAt(0).toUpperCase() + specReq.slice(1)}` as keyof typeof user;
      return user[key] === true;
    });
  }, [user]);

  const loadRoomEquipment = useCallback(async (addressId: string, roomTypeCode: string, visitId: string) => {
    setRoomEquipLoading(true);
    try {
      const eq = await api.getObjectEquipment(addressId, { exclude_visit_id: visitId, binding_level: 'room', room_type_code: roomTypeCode });
      const filtered = filterBySpec(eq);
      setRoomEquipment(filtered);
      setSelectedRoomEquipIds(filtered.map((e: any) => e.id));
    } catch { /* ignore */ }
    setRoomEquipLoading(false);
  }, [filterBySpec]);

  const loadOtherRoomsEquipment = useCallback(async (addressId: string, currentRoomTypeCode: string, visitId: string) => {
    setOtherRoomsLoading(true);
    try {
      const eq = await api.getOtherRoomsEquipment({
        address_id: addressId,
        current_room_type_code: currentRoomTypeCode,
        exclude_visit_id: visitId,
      });
      setOtherRoomsEquipment(filterBySpec(eq));
    } catch { /* ignore */ }
    setOtherRoomsLoading(false);
  }, [filterBySpec]);

  const handleTransferEquipment = useCallback(async (equipmentId: string, newRoomTypeCode: string) => {
    setTransferringId(equipmentId);
    try {
      await api.createRoomChangeProposal({
        objectEquipmentId: equipmentId,
        newRoomTypeCode,
      });
      message.success('Запрос на перенос отправлен. Оборудование сразу доступно в этом помещении.');
      // Обновляем список — оборудование теперь в текущем помещении
      if (visit?.addressId && visit?.id) {
        await loadOtherRoomsEquipment(visit.addressId, newRoomTypeCode, visit.id);
        // Перезагрузить оборудование текущего помещения
        await loadRoomEquipment(visit.addressId, newRoomTypeCode, visit.id);
      }
    } catch (err: any) {
      message.error(err.message || 'Ошибка переноса');
    }
    setTransferringId(null);
  }, [visit, message, loadOtherRoomsEquipment, loadRoomEquipment]);

  const handleCreateRoomAndTransfer = useCallback(async () => {
    if (!newRoomTypeCode || newRoomSelectedEquipIds.length === 0) return;
    setNewRoomTransferring(true);
    try {
      // Переносим каждое выбранное оборудование в новое помещение
      for (const eqId of newRoomSelectedEquipIds) {
        await api.createRoomChangeProposal({
          objectEquipmentId: eqId,
          newRoomTypeCode,
        });
      }
      message.success(`Оборудование (${newRoomSelectedEquipIds.length} шт.) перенесено в помещение "${rmTypeMap.get(newRoomTypeCode)?.name || newRoomTypeCode}"`);
      // Сбрасываем состояние
      setNewRoomMode(false);
      setNewRoomTypeCode(null);
      setNewRoomObjectEquipment([]);
      setNewRoomSelectedEquipIds([]);
      // Обновляем списки
      if (visit?.addressId && visit?.id) {
        await loadEquipmentRooms(visit.addressId, visit.id);
      }
    } catch (err: any) {
      message.error(err.message || 'Ошибка переноса');
    }
    setNewRoomTransferring(false);
  }, [newRoomTypeCode, newRoomSelectedEquipIds, rmTypeMap, message, visit, loadEquipmentRooms]);

  const handleSelectNewRoomType = useCallback(async (roomTypeCode: string) => {
    setNewRoomTypeCode(roomTypeCode);
    // Загружаем всё оборудование объекта для переноса (включая из других помещений)
    if (visit?.addressId && visit?.id) {
      const eq = await api.getObjectEquipment(visit.addressId, { exclude_visit_id: visit.id });
      setNewRoomObjectEquipment(filterBySpec(eq));
    }
  }, [visit, filterBySpec]);

  const handleOpenAddModal = useCallback(async () => {
    let currentVisit = visit;
    if (!currentVisit?.id) {
      try {
        const values = await form.validateFields();
        setSaving(true);
        const data: any = {
          addressId: values.addressId,
          engineerName: values.engineerName,
          dateStart: values.dateStart.format('YYYY-MM-DD'),
          timeStart: values.timeStart ? values.timeStart.format('HH:mm') : dayjs().format('HH:mm'),
          season: values.season,
        };
        // Автопривязка заявок для нового визита
        data.autoAssignRequests = true;
        localStorage.setItem('lastEngineerName', values.engineerName);
        const v = isOffline() ? await api.createVisitOffline(data) : await api.createVisit(data);

        // Сервер вернул существующий визит (дубликат по адресу)
        if (v.existingVisit) {
          message.info('У вас уже есть активный визит по этому адресу. Перенаправляем...');
          navigate(`/visit/${v.id}`, { replace: true });
          setSaving(false);
          return;
        }

        setVisit(v);
        navigate(`/visit/${v.id}`, { replace: true });
        currentVisit = v;
        setSaving(false);
      } catch (err: any) {
        setSaving(false);
        if (err.errorFields) return;
        message.error(err.message || 'Ошибка сохранения визита');
        return;
      }
    }
    setAddModalOpen(true);
    setAddModalTab('room');
    setSelectedRoom(null);
    setRoomEquipment([]);
    setSelectedRoomEquipIds([]);
    setOtherRoomsEquipment([]);
    await loadEquipmentRooms(currentVisit.id, currentVisit.addressId);
  }, [visit, form, navigate, loadEquipmentRooms, message]);

  const handleSelectRoom = useCallback(async (roomCode: string) => {
    setSelectedRoom(roomCode);
    if (visit?.addressId && visit?.id) {
      await loadRoomEquipment(visit.addressId, roomCode, visit.id);
      await loadOtherRoomsEquipment(visit.addressId, roomCode, visit.id);
    }
  }, [visit, loadRoomEquipment, loadOtherRoomsEquipment]);

  const CLIMATE_INDOOR_CODES = ['splitvn', 'mssvn', 'vrv_vn'];
  const CLIMATE_OUTDOOR_CODES = ['splitnar', 'mssnar', 'vrv_nar'];

  const handleAddEquipmentBatch = useCallback(async (equipIds: string[], equipment: any[]) => {
    if (!visit?.id || equipIds.length === 0) return;
    setAddingEquipment(true);
    try {
      // Разделяем оборудование на климатическое (внутренние блоки) и остальное
      const climateIndoor: any[] = [];
      const otherEquipment: any[] = [];

      for (const eqId of equipIds) {
        const eq = equipment.find(e => e.id === eqId);
        if (!eq) continue;
        if (CLIMATE_INDOOR_CODES.includes(eq.equipmentTypeCode)) {
          climateIndoor.push(eq);
        } else {
          otherEquipment.push(eq);
        }
      }

      // Определяем целевой roomTypeCode из контекста (выбранное помещение)
      const targetRoomTypeCode = selectedRoom || '';

      // Для климатического оборудования — одна групповая задача на помещение
      if (climateIndoor.length > 0) {
        const firstEq = climateIndoor[0];
        const eqType = eqTypeMap.get(firstEq.equipmentTypeCode);
        const rmType = firstEq.roomTypeCode ? rmTypeMap.get(firstEq.roomTypeCode) : null;

        const taskData = {
          taskType: 'group_climate' as const,
          equipmentTypeId: eqType?.id || '',
          roomTypeId: rmType?.id || '',
          roomTypeCode: firstEq.roomTypeCode || '',
          equipmentItemIds: climateIndoor.map(eq => eq.id),
        };
        await api.createTask(visit.id, taskData);

        // Создаём room_change proposal для оборудования, у которого roomTypeCode не совпадает с целевым
        for (const eq of climateIndoor) {
          if (eq.roomTypeCode !== targetRoomTypeCode && targetRoomTypeCode) {
            try {
              await api.createRoomChangeProposal({
                objectEquipmentId: eq.id,
                newRoomTypeCode: targetRoomTypeCode,
              });
            } catch { /* proposal may already exist */ }
          }
        }
      }

      // Для остального оборудования — индивидуальные задачи
      for (const eq of otherEquipment) {
        const eqType = eqTypeMap.get(eq.equipmentTypeCode);
        const rmType = eq.roomTypeCode ? rmTypeMap.get(eq.roomTypeCode) : null;
        const taskData = {
          equipmentTypeId: eqType?.id || '',
          roomTypeId: rmType?.id || '',
          objectEquipmentId: eq.id,
          comment: eq.locationDescription || '',
          brand: eq.brand || '',
          model: eq.model || '',
          serialNumber: eq.serialNumber || '',
        };
        if (isOffline()) {
          await api.createTaskOffline(visit.id, taskData);
        } else {
          await api.createTask(visit.id, taskData);
        }

        // Создаём room_change proposal, если оборудование добавляется в другое помещение
        if (eq.roomTypeCode !== targetRoomTypeCode && targetRoomTypeCode) {
          try {
            await api.createRoomChangeProposal({
              objectEquipmentId: eq.id,
              newRoomTypeCode: targetRoomTypeCode,
            });
          } catch { /* proposal may already exist */ }
        }
      }

      const v = await api.getVisit(visit.id);
      setTasks(v.tasks || []);
      setAddModalOpen(false);
      const totalTasks = (climateIndoor.length > 0 ? 1 : 0) + otherEquipment.length;
      message.success(`Добавлено задач: ${totalTasks}`);
    } catch (err: any) {
      message.error(err.message || 'Ошибка добавления');
    }
    setAddingEquipment(false);
  }, [visit, eqTypeMap, rmTypeMap, message, selectedRoom]);

  const handleAddNewTask = async (values: any) => {
    if (!visit?.id) { message.warning('Сначала сохраните визит'); return; }
    if (addingEquipment) return; // Защита от повторных вызовов
    if (!values.roomTypeId && !values.comment) {
      message.warning('Укажите тип помещения или комментарий');
      return;
    }

    // Валидация serialNumber для счётчиков
    const eqType = equipmentTypes.find(e => e.id === values.equipmentTypeId);
    const METER_CODES = ['schetchik_electroshc', 'schetchik_hvs', 'schetchik_gvs', 'meter_gas'];
    if (eqType && METER_CODES.includes(eqType.code)) {
      if (!values.serialNumber || values.serialNumber.trim() === '') {
        message.warning('Серийный номер обязателен для приборов учёта');
        return;
      }
    }

    setAddingEquipment(true);
    try {
      const taskData = {
        equipmentTypeId: values.equipmentTypeId,
        roomTypeId: values.roomTypeId || '',
        comment: values.comment || '',
        brand: values.brand || '',
        model: values.model || '',
        serialNumber: values.serialNumber || '',
      };
      let createdTaskId: string | undefined;
      if (isOffline()) {
        await api.createTaskOffline(visit.id, taskData);
      } else {
        const createdTask = await api.createTask(visit.id, taskData);
        createdTaskId = createdTask?.id;
      }

      if (proposeEquipment && !isOffline()) {
        const eqType = equipmentTypes.find(e => e.id === values.equipmentTypeId);
        const rmType = roomTypes.find(r => r.id === values.roomTypeId);
        try {
          await api.createProposal({
            addressId: visit.addressId,
            equipmentTypeCode: eqType?.code || '',
            roomTypeCode: rmType?.code || '',
            brand: values.brand || '',
            model: values.model || '',
            serialNumber: values.serialNumber || '',
            locationDescription: values.comment || '',
            coolingCapacityKw: values.coolingCapacityKw ?? null,
            taskId: createdTaskId,
          });
          message.success('Предложение отправлено администратору');
        } catch (err: any) {
          // Если сервер вернул 409 (дубликат), не показываем ошибку — задача уже создана
          if (err.status === 409) {
            message.info('Предложение уже ожидает модерации');
          } else {
            message.warning('Задача создана, но предложение не удалось отправить');
          }
        }
      }

      const v = await api.getVisit(visit.id);
      setTasks(v.tasks || []);
      setAddModalOpen(false);
      newTaskForm.resetFields();
    } catch (err: any) {
      message.error(err.message || 'Ошибка добавления');
    } finally {
      setAddingEquipment(false);
    }
  };

  const handleDeleteTask = async (taskId: string) => {
    if (!visit?.id) return;
    
    // Проверяем, является ли задача виртуальной (group_climate)
    if (taskId.startsWith('virtual_climate_')) {
      // Находим виртуальную задачу и удаляем все реальные задачи из группы
      const virtualTask = displayTasks.find((t: any) => t.id === taskId);
      if (virtualTask && virtualTask._sourceTaskIds && virtualTask._sourceTaskIds.length > 0) {
        // Удаляем все реальные задачи из группы
        for (const realTaskId of virtualTask._sourceTaskIds) {
          await api.deleteTask(visit.id, realTaskId);
        }
        const v = await api.getVisit(visit.id);
        setTasks(v.tasks || []);
        message.success(`Удалено задач: ${virtualTask._sourceTaskIds.length}`);
      }
      return;
    }
    
    await api.deleteTask(visit.id, taskId);
    const v = await api.getVisit(visit.id);
    setTasks(v.tasks || []);
    message.success('Задача удалена');
  };

  const handleComplete = async () => {
    if (!visit?.id) return;
    const completedTasks = tasks.filter(t => t.status === 'completed');
    if (completedTasks.length === 0) { message.warning('Должна быть хотя бы 1 выполненная задача'); return; }

    const notStartedTasks = tasks.filter(t => t.status === 'not_started');
    if (notStartedTasks.length > 0) {
      const names = notStartedTasks.map(t => t.equipmentType?.name || 'оборудование').join(', ');
      message.warning(`Начните или удалите задачи: ${names}`);
      return;
    }

    const missingFields: string[] = [];
    for (const task of tasks) {
      if (task.status !== 'completed' && task.status !== 'in_progress') continue;
      const eqCode = task.equipmentType?.code || '';
      const params = (task.parameters || {}) as Record<string, any>;
      const eqName = task.equipmentType?.name || 'оборудование';
      const requiredParams = REQUIRED_PARAMS_CONFIG[eqCode] || [];

      // Проверка brand/model/serialNumber (обязательны для всех типов оборудования, кроме group_climate)
      // Fallback на objectEquipment: если в задаче пусто, но в справочнике есть — не считаем ошибкой
      if (task.taskType !== 'group_climate') {
        const oe = task.objectEquipment;
        const brand = task.brand || oe?.brand;
        const model = task.model || oe?.model;
        const serialNumber = task.serialNumber || oe?.serialNumber;
        if (!brand || !brand.trim()) {
          missingFields.push(`${eqName}: Изготовитель`);
        }
        if (!model || !model.trim()) {
          missingFields.push(`${eqName}: Модель`);
        }
        if (!serialNumber || !serialNumber.trim()) {
          missingFields.push(`${eqName}: Серийный номер`);
        }
      }

      for (const rp of requiredParams) {
        const val = params[rp.key];
        if (rp.type === 'number') {
          if (val === undefined || val === null || val === '') {
            missingFields.push(`${eqName}: ${rp.label}`);
          }
        } else {
          if (!val || !String(val).trim()) {
            missingFields.push(`${eqName}: ${rp.label}`);
          }
        }
      }
    }
    if (missingFields.length > 0) {
      message.error(`Заполните обязательные поля: ${missingFields.join(', ')}`);
      return;
    }

    try {
      if (isOffline()) {
        await api.completeVisitOffline(visit.id);
      } else {
        await api.completeVisit(visit.id);
      }
      navigate(`/visit/${visit.id}/report`);
    } catch (err: any) {
      message.error(err?.message || 'Не удалось завершить визит');
    }
  };

  const handleDeleteVisit = async () => {
    if (!visit?.id) return;
    try {
      if (isOffline()) {
        await api.deleteVisitOffline(visit.id);
      } else {
        await api.deleteVisit(visit.id);
      }
      navigate('/');
    } catch (err: any) {
      // Обработка ошибки при попытке удалить чужой визит
      if (err.message?.includes('только свои визиты') || err.message?.includes('403')) {
        Modal.error({
          title: 'Невозможно удалить визит',
          content: 'Вы можете удалять только визиты, которые создали сами. Этот визит был создан другим инженером.',
          icon: <ExclamationCircleOutlined />,
        });
      } else {
        message.error(err.message || 'Ошибка удаления визита');
      }
    }
  };

  const CLONEABLE_STATUSES = ['completed', 'sent', 'sent_by_engineer', 'sent_by_tm', 'corrected_by_tm'];

  const handleClone = async () => {
    if (!visit?.id) return;
    const fullAddress = visit.address?.fullAddress || 'адрес не указан';
    const tasksCount = tasks.length;
    const now = dayjs();
    const seasonLabel = determineSeason(now) === 'winter' ? 'зима' : 'лето';

    Modal.confirm({
      title: 'Клонирование визита',
      content: (
        <div>
          <p>Будет создан новый визит на адрес: <strong>{fullAddress}</strong> с {tasksCount} {tasksCount === 1 ? 'задачей' : tasksCount < 5 ? 'задачами' : 'задачами'}.</p>
          <p style={{ color: '#D97706' }}>⚠️ Измеряемые параметры и фотографии нужно заполнить заново.</p>
          <p>Дата нового визита: <strong>{now.format('DD.MM.YYYY')}</strong> (сезон: {seasonLabel})</p>
        </div>
      ),
      okText: 'Клонировать',
      cancelText: 'Отмена',
      onOk: async () => {
        try {
          const result = await api.cloneVisit(visit.id);
          message.success(result.message || `Визит клонирован. Создано задач: ${result.tasksCount}`);
          navigate('/visit/' + result.id);
        } catch (err: any) {
          if (err.status === 409) {
            message.warning('У вас уже есть активный визит по этому адресу в текущем месяце');
          } else if (err.status === 423) {
            message.warning('Визит сейчас редактируется другим инженером');
          } else {
            message.error(err.message || 'Ошибка клонирования визита');
          }
        }
      },
    });
  };

  const getVisitActions = () => {
    const items: any[] = [];
    const isDeleted = visit?.isDeleted;
    const isCloneable = !isNew && visit && !isDeleted && !isOffline() && CLONEABLE_STATUSES.includes(visit.status);

    if (isCloneable) {
      items.push({
        key: 'clone',
        icon: <CopyOutlined />,
        label: 'Клонировать',
        style: { color: '#0F766E' },
      });
    }

    if (!isNew && visit) {
      items.push({
        key: 'delete',
        icon: <DeleteOutlined />,
        label: 'Удалить визит',
        danger: true,
      });
    }

    return items;
  };

  const handleVisitAction = (key: string) => {
    if (key === 'clone') {
      handleClone();
    } else if (key === 'delete') {
      Modal.confirm({
        title: 'Удалить визит?',
        content: 'Визит будет скрыт из списка. Данные сохранятся для аудита.',
        okText: 'Удалить',
        okType: 'danger',
        cancelText: 'Отмена',
        onOk: handleDeleteVisit,
      });
    }
  };

  const getPhotoProgress = (task: any) => {
    if (task.taskType === 'group_climate') {
      const items = task.equipmentItems || [];
      const totalPhotos = items.reduce((sum: number, item: any) => sum + (item.photos?.length || 0), 0);
      const required = items.length * 2;
      return `${totalPhotos}/${required}`;
    }
    const photos = task.photos || [];
    const required = task.equipmentType?.photosRequired || 1;
    return `${photos.length}/${required}`;
  };

  const columns = [
    {
      title: 'Оборудование',
      dataIndex: ['equipmentType', 'name'],
      key: 'equipment',
      render: (_: any, r: any) => {
        if (r.taskType === 'group_climate') {
          const items = r.equipmentItems || [];
          return (
            <div>
              <span style={{ fontWeight: 500 }}><WarningOutlined style={{ marginRight: 6 }} />Климатическое оборудование</span>
              <div style={{ fontSize: 12, color: '#666' }}>
                Единиц: {items.length}
                {items.length > 0 && (() => {
                  const okCount = items.filter((i: any) => i.status === 'ok').length;
                  const notOkCount = items.filter((i: any) => i.status === 'not_ok').length;
                  return (
                    <>
                      {okCount > 0 && <span style={{ color: '#52c41a' }}> · <CheckCircleOutlined style={{ marginRight: 2 }} />{okCount}</span>}
                      {notOkCount > 0 && <span style={{ color: '#ff4d4f' }}> · <WarningOutlined style={{ marginRight: 2 }} />{notOkCount}</span>}
                    </>
                  );
                })()}
              </div>
            </div>
          );
        }
        return <span style={{ fontWeight: 500 }}>{r.equipmentType?.name}</span>;
      },
    },
    {
      title: 'Местоположение',
      key: 'comment',
      render: (_: any, r: any) => r.roomType?.name || r.comment || '—',
    },
    {
      title: 'Фото',
      key: 'photos',
      width: 80,
      render: (_: any, r: any) => <span className="photo-progress"><CameraOutlined style={{ marginRight: 4 }} />{getPhotoProgress(r)}</span>,
    },
    {
      title: 'Статус',
      key: 'status',
      width: 110,
      render: (_: any, r: any) => {
        const st = STATUS_MAP[r.status] || STATUS_MAP.not_started;
        return <Tag color={st.color}>{st.label}</Tag>;
      },
    },
    {
      title: '',
      key: 'actions',
      width: 50,
      render: (_: any, r: any) => (
        <span onClick={(e) => e.stopPropagation()}>
          <Popconfirm title="Удалить задачу?" onConfirm={() => handleDeleteTask(r.id)} okText="Да" cancelText="Нет">
            <Button type="text" danger icon={<DeleteOutlined />} size="small" />
          </Popconfirm>
        </span>
      ),
    },
  ];

  if (loading) return <div style={{ textAlign: 'center', padding: 40 }}><Spin /></div>;

  // Группировка задач по комнатам для мобильного вида
  const tasksByRoom = isMobile ? (() => {
    const groups = new Map<string, { roomName: string; tasks: any[] }>();
    for (const task of tasks) {
      const roomKey = task.roomTypeCode || task.room_type_id || task.roomType?.name || 'Без помещения';
      const roomName = task.roomType?.name || task.comment || 'Без помещения';
      if (!groups.has(roomKey)) {
        groups.set(roomKey, { roomName, tasks: [] });
      }
      groups.get(roomKey)!.tasks.push(task);
    }
    return Array.from(groups.entries()).map(([key, val]) => ({ key, ...val }));
  })() : [];

  const getStatusIcon = (status: string) => {
    switch (status) {
      case 'completed':
        return <CheckCircleOutlined className="status-icon status-icon-completed" aria-label="Выполнено" />;
      case 'in_progress':
        return <SyncOutlined className="status-icon status-icon-in-progress" aria-label="В работе" />;
      default:
        return <ClockCircleOutlined className="status-icon status-icon-not-started" aria-label="Не начато" />;
    }
  };

  const navigateToTask = (record: any) => {
    if (visit?.id) {
      // Для виртуальных задач — переходим к первой реальной задаче, передавая все ID группы
      if (record._sourceTaskIds && record._sourceTaskIds.length > 0) {
        const firstTaskId = record._sourceTaskIds[0];
        navigate(`/visit/${visit.id}/task/${firstTaskId}/group`, {
          state: { sourceTaskIds: record._sourceTaskIds }
        });
      } else if (record.taskType === 'group_climate') {
        navigate(`/visit/${visit.id}/task/${record.id}/group`);
      } else {
        navigate(`/visit/${visit.id}/task/${record.id}`);
      }
    }
  };

  // Виртуальная группировка: splitvn/mssvn/vrv_vn группируем по помещениям в group_climate
  const CLIMATE_CODES = ['splitvn', 'mssvn', 'vrv_vn'];
  const displayTasks = (() => {
    const climateByRoom = new Map<string, { room: any; tasks: any[] }>();
    const otherTasks: any[] = [];
    
    for (const task of tasks) {
      const eqCode = task.equipmentType?.code || '';
      if (CLIMATE_CODES.includes(eqCode) && task.taskType !== 'group_climate') {
        // Индивидуальная задача климатического оборудования — группируем по помещению
        const roomCode = task.roomType?.code || task.roomTypeCode || '';
        const roomKey = roomCode || task.roomTypeId || task.room_type_id || '__no_room__';
        const room = task.roomType || { code: roomCode, name: task.roomType?.name || 'Без помещения' };
        if (!climateByRoom.has(roomKey)) {
          climateByRoom.set(roomKey, { room, tasks: [] });
        }
        climateByRoom.get(roomKey)!.tasks.push(task);
      } else {
        otherTasks.push(task);
      }
    }
    
    // Создаём виртуальные group_climate задачи для каждой группы
    const virtualClimateTasks = Array.from(climateByRoom.entries()).map(([roomKey, { room, tasks: roomTasks }]) => {
      // Вычисляем статус виртуальной задачи на основе статусов реальных задач
      const allCompleted = roomTasks.every(t => t.status === 'completed');
      const anyInProgress = roomTasks.some(t => t.status === 'in_progress');
      const virtualStatus = allCompleted ? 'completed' : anyInProgress ? 'in_progress' : 'not_started';

      return {
        id: `virtual_climate_${roomKey}`,
        taskType: 'group_climate' as const,
        equipmentType: { name: 'Климатическое оборудование', code: 'climate' },
        roomType: room,
        status: virtualStatus,
        equipmentItems: roomTasks.map(t => ({
          id: t.id,
          objectEquipmentId: t.objectEquipmentId,
          status: t.conclusion === 'ok' ? 'ok' : t.conclusion === 'faulty' ? 'not_ok' : null,
          photos: t.photos || [],
          _sourceTaskId: t.id, // Для навигации
        })),
        _virtualRoomKey: roomKey,
        _sourceTaskIds: roomTasks.map(t => t.id), // Для навигации
      };
    });
    
    return [...virtualClimateTasks, ...otherTasks];
  })();

  // Определение текущего шага визита
  const getVisitStep = (): number => {
    if (isNew || !visit) return 0;
    const hasTasks = tasks.length > 0;
    const allTasksDone = tasks.length > 0 && tasks.every((t: any) => t.status === 'completed');
    const allPhotosDone = tasks.length > 0 && tasks.every((t: any) => {
      const before = (t.photos || []).filter((p: any) => p.moment === 'before').length;
      const after = (t.photos || []).filter((p: any) => p.moment === 'after').length;
      const required = t.equipmentType?.photosRequired || 1;
      return before >= required && after >= required;
    });
    if (['completed', 'sent', 'sent_by_engineer', 'sent_by_tm', 'corrected_by_tm'].includes(visit.status)) return 3;
    if (allTasksDone && allPhotosDone) return 3;
    if (allTasksDone) return 2;
    if (hasTasks) return 1;
    return 0;
  };

  return (
    <div className={`page-container${isMobile ? ' page-with-bottom-nav' : ''}`}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16 }}>
        <Button icon={<ArrowLeftOutlined />} onClick={() => navigate('/')}>Назад</Button>
        <div className="page-title" style={{ margin: 0, flex: 1 }}>
          {isNew ? 'Новый визит' : 'Визит'}
          {!isNew && visit?.importedRequests?.length > 0 && (
            <Tag color="green" style={{ marginLeft: 8, fontSize: 13 }}>{visit.importedRequests[0].externalRequestId}</Tag>
          )}
        </div>
        <NotificationBell />
        <TorchButton />
        {!isNew && visit && getVisitActions().length > 0 && (
          <Dropdown menu={{ items: getVisitActions(), onClick: ({ key }) => handleVisitAction(key as string) }} trigger={['click']}>
            <Button type="text" icon={<EllipsisOutlined style={{ fontSize: 18 }} />} />
          </Dropdown>
        )}
      </div>

      {/* Steps — прогресс-индикатор визита */}
      {!isNew && visit && (
        <Card size="small" style={{ marginBottom: 16, borderRadius: 12 }}>
          <Steps
            size="small"
            current={getVisitStep()}
            items={[
              { title: 'Адрес' },
              { title: `Задачи (${tasks.filter((t: any) => t.status === 'completed').length}/${tasks.length})` },
              { title: 'Фото' },
              { title: 'Отчёт' },
            ]}
          />
        </Card>
      )}

      <div style={{ background: '#fff', borderRadius: 8, padding: 16, marginBottom: 16 }}>
        <Form form={form} layout="vertical" onValuesChange={markAutoSaveDirty}>
          <Form.Item label="Инженер" name="engineerName" rules={[{ required: true, message: 'Выберите инженера' }]}>
            {user?.role === 'tm' && isNew ? (
              <Select
                showSearch
                optionFilterProp="label"
                placeholder="Выберите инженера или создайте визит под собой"
                allowClear
                onChange={(value: string, option: any) => {
                  setSelectedEngineerId(option?.engineerId || null);
                  form.setFieldsValue({ engineerName: value });
                }}
                options={[
                  { label: '— Без инженера (визит под собой) —', value: user?.fullName || '', engineerId: null },
                  ...tmEngineers.map((e: any) => ({ label: e.fullName, value: e.fullName, engineerId: e.id })),
                ]}
              />
            ) : user?.role === 'engineer' ? (
              <Input disabled placeholder={user?.fullName || ''} />
            ) : (
              <Input placeholder="Иванов П.С." />
            )}
          </Form.Item>
          <Form.Item label="Адрес" name="addressSearch" rules={[{ required: true, message: 'Выберите адрес' }]}>
            <Select
              showSearch
              filterOption={false}
              onSearch={searchAddresses}
              placeholder="Начните вводить адрес..."
              onChange={(v: string) => {
                handleAddressSelect(v);
              }}
              options={addressOptions.map((a: any) => ({ label: a.objectCode ? `[${a.objectCode}] ${a.fullAddress}` : a.fullAddress, value: a.id, dataId: a.id }))}
              notFoundContent="Адрес не найден"
            />
          </Form.Item>
          <Form.Item name="addressId" hidden><Input /></Form.Item>
          <Space style={{ width: '100%' }} size="middle">
            <Form.Item label="Дата" name="dateStart" rules={[{ required: true }]}>
              <DatePicker format="DD.MM.YYYY" onChange={handleDateChange} disabled />
            </Form.Item>
            <Form.Item label="Время" name="timeStart" rules={[{ required: true }]}>
              <TimePicker format="HH:mm" />
            </Form.Item>
            <Form.Item label="Сезон" name="season" rules={[{ required: true }]}>
              <Select style={{ width: 120 }} options={[{ label: 'Лето', value: 'summer' }, { label: 'Зима', value: 'winter' }]} />
            </Form.Item>
          </Space>
        </Form>
        <Space>
          <Button type="primary" onClick={handleSave} loading={saving} icon={<SaveOutlined />}>Сохранить</Button>
          {!isNew && (autoSaving || lastSavedAt) && (
            <span style={{ fontSize: 12, color: '#999' }}>
              {autoSaving ? 'Автосохранение...' : `Сохранено ${dayjs(lastSavedAt).fromNow()}`}
            </span>
          )}
        </Space>
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
        <div style={{ fontWeight: 600, fontSize: 16 }}>Проведённые работы</div>
        <Button type="dashed" icon={<PlusOutlined />} onClick={handleOpenAddModal}>Добавить оборудование</Button>
      </div>

      {!isMobile ? (
        <Table
          dataSource={displayTasks}
          columns={columns}
          rowKey="id"
          pagination={false}
          size="small"
          onRow={(record) => ({
            onClick: () => navigateToTask(record),
            style: { cursor: 'pointer' },
          })}
        />
      ) : (
        <div className="mobile-task-list">
          {tasksByRoom.length === 0 ? (
            <Empty description="Нет задач" />
          ) : (
            tasksByRoom.map((group) => (
              <div key={group.key} className="room-group">
                <div className="room-group-header">
                  <EnvironmentOutlined style={{ marginRight: 6 }} />{group.roomName}
                </div>
                {group.tasks.map((task: any) => {
                  const eqName = task.taskType === 'group_climate'
                    ? 'Климатическое оборудование'
                    : (task.equipmentType?.name || 'Оборудование');
                  const subtitle = task.taskType === 'group_climate'
                    ? `Единиц: ${(task.equipmentItems || []).length}`
                    : [task.roomType?.name, task.equipmentType?.name].filter(Boolean).join(' · ');
                  const overflowItems = [
                    { key: 'edit', label: 'Редактировать', icon: <EditOutlined /> },
                    { key: 'delete', label: 'Удалить', icon: <DeleteOutlined />, danger: true },
                    { key: 'photos', label: 'Перейти к фото', icon: <PictureOutlined /> },
                  ];
                  return (
                    <div
                      key={task.id}
                      className="task-card"
                      onClick={() => navigateToTask(task)}
                    >
                      <div className="task-card-content">
                        <div className="task-card-title">{eqName}</div>
                        <div className="task-card-subtitle">{subtitle}</div>
                      </div>
                      <div className="task-card-meta">
                        <span className="photo-progress">
                          <CameraOutlined /> {getPhotoProgress(task)}
                        </span>
                        {getStatusIcon(task.status)}
                        <span onClick={(e) => e.stopPropagation()}>
                          <Dropdown
                            menu={{
                              items: overflowItems,
                              onClick: ({ key }) => {
                                if (key === 'edit') navigateToTask(task);
                                else if (key === 'delete') {
                                  Modal.confirm({
                                    title: 'Удалить задачу?',
                                    okText: 'Да',
                                    cancelText: 'Нет',
                                    onOk: () => handleDeleteTask(task.id),
                                  });
                                }
                                else if (key === 'photos') navigateToTask(task);
                              },
                            }}
                            trigger={['click']}
                          >
                            <EllipsisOutlined style={{ fontSize: 18, padding: '0 4px' }} />
                          </Dropdown>
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
      )}

      {visit && (
        <div style={{ marginTop: 16 }}>
          <Button type="primary" size="large" icon={<CheckOutlined />} onClick={handleComplete} disabled={tasks.filter(t => t.status === 'completed').length === 0} block>
            <CheckCircleOutlined style={{ marginRight: 4 }} />Завершить визит
          </Button>
        </div>
      )}

      <Modal
        title="Добавление оборудования"
        open={addModalOpen}
        onCancel={() => { setAddModalOpen(false); newTaskForm.resetFields(); setSelectedRoom(null); setNewRoomMode(false); setNewRoomTypeCode(null); setNewRoomObjectEquipment([]); setNewRoomSelectedEquipIds([]); }}
        footer={null}
        width={600}
      >
        {(() => {
          const tabItems = [
          {
            key: 'room',
            label: 'Уровень помещения',
            children: roomsLoading ? (
              <div style={{ textAlign: 'center', padding: 24 }}><Spin /></div>
            ) : newRoomMode ? (
              // Режим создания нового помещения
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
                  <Button size="small" icon={<ArrowLeftOutlined />} onClick={() => { setNewRoomMode(false); setNewRoomTypeCode(null); setNewRoomObjectEquipment([]); setNewRoomSelectedEquipIds([]); }}>
                    Назад
                  </Button>
                  <span style={{ fontWeight: 500 }}>Создать помещение</span>
                </div>
                {!newRoomTypeCode ? (
                  <>
                    <div style={{ marginBottom: 12 }}>Выберите тип помещения:</div>
                    <Select
                      style={{ width: '100%' }}
                      placeholder="Выберите тип помещения"
                      onChange={handleSelectNewRoomType}
                      options={roomTypes.map((rt: any) => ({ value: rt.code, label: rt.name }))}
                    />
                  </>
                ) : (
                  <>
                    <div style={{ marginBottom: 12 }}>
                      Помещение: <Tag color="green">{rmTypeMap.get(newRoomTypeCode)?.name || newRoomTypeCode}</Tag>
                    </div>
                    {newRoomObjectEquipment.length === 0 ? (
                      <Empty description="Нет оборудования на объекте" />
                    ) : (
                      <>
                        <div style={{ marginBottom: 8, color: '#666', fontSize: 13 }}>
                          Выберите оборудование для переноса в новое помещение:
                        </div>
                        <div style={{ marginBottom: 8 }}>
                          <Checkbox
                            checked={newRoomSelectedEquipIds.length === newRoomObjectEquipment.length}
                            onChange={(e) => setNewRoomSelectedEquipIds(e.target.checked ? newRoomObjectEquipment.map(eq => eq.id) : [])}
                          >
                            Выбрать все ({newRoomObjectEquipment.length})
                          </Checkbox>
                        </div>
                        <List
                          size="small"
                          bordered
                          dataSource={newRoomObjectEquipment}
                          style={{ maxHeight: 300, overflowY: 'auto' }}
                          renderItem={(eq: any) => {
                            const eqType = eqTypeMap.get(eq.equipmentTypeCode);
                            const checked = newRoomSelectedEquipIds.includes(eq.id);
                            return (
                              <List.Item
                                style={{ cursor: 'pointer', padding: '8px 4px' }}
                                onClick={() => {
                                  if (checked) setNewRoomSelectedEquipIds(newRoomSelectedEquipIds.filter(id => id !== eq.id));
                                  else setNewRoomSelectedEquipIds([...newRoomSelectedEquipIds, eq.id]);
                                }}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
                                  <Checkbox checked={checked} />
                                  <div style={{ flex: 1 }}>
                                    <div style={{ fontWeight: 500 }}>
                                      {eqType?.name || eq.equipmentTypeCode}
                                      {eq.brand && <span style={{ color: '#666', fontWeight: 400 }}> · {eq.brand} {eq.model || ''}</span>}
                                    </div>
                                    <div style={{ fontSize: 12, color: '#888' }}>
                                      {eq.roomTypeCode ? (
                                        <span><EnvironmentOutlined style={{ marginRight: 4 }} />{rmTypeMap.get(eq.roomTypeCode)?.name || eq.roomTypeCode}</span>
                                      ) : (
                                        <span><HomeOutlined style={{ marginRight: 4 }} />Уровень объекта</span>
                                      )}
                                      {eq.serialNumber && <span> · SN: {eq.serialNumber}</span>}
                                    </div>
                                  </div>
                                </div>
                              </List.Item>
                            );
                          }}
                        />
                        <Button
                          type="primary"
                          block
                          style={{ marginTop: 12 }}
                          disabled={newRoomSelectedEquipIds.length === 0}
                          loading={newRoomTransferring}
                          onClick={handleCreateRoomAndTransfer}
                        >
                          Перенести в помещение {newRoomSelectedEquipIds.length > 0 ? `(${newRoomSelectedEquipIds.length})` : ''}
                        </Button>
                      </>
                    )}
                  </>
                )}
              </>
            ) : equipmentRooms.length === 0 ? (
              <Empty description="Нет доступных помещений с оборудованием">
                <Button type="dashed" icon={<PlusOutlined />} onClick={() => setNewRoomMode(true)}>
                  Создать помещение
                </Button>
              </Empty>
            ) : (
              <>
                {!selectedRoom ? (
                  <>
                    <List
                      header={<div style={{ fontWeight: 500 }}>Выберите помещение:</div>}
                      bordered
                      dataSource={equipmentRooms}
                      renderItem={(room: any) => (
                        <List.Item
                          style={{ cursor: 'pointer' }}
                          onClick={() => handleSelectRoom(room.code)}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%' }}>
                            <span>{room.name}</span>
                            <Tag>{room.count} ед.</Tag>
                          </div>
                        </List.Item>
                      )}
                    />
                    <Button
                      type="dashed"
                      icon={<PlusOutlined />}
                      block
                      style={{ marginTop: 12 }}
                      onClick={() => setNewRoomMode(true)}
                    >
                      Создать новое помещение
                    </Button>
                  </>
                ) : (
                  <>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
                      <Button size="small" icon={<ArrowLeftOutlined />} onClick={() => { setSelectedRoom(null); setRoomEquipment([]); setSelectedRoomEquipIds([]); }}>
                        Назад
                      </Button>
                      <span style={{ fontWeight: 500 }}>
                        {rmTypeMap.get(selectedRoom)?.name || selectedRoom}
                      </span>
                    </div>
                    {roomEquipLoading ? (
                      <div style={{ textAlign: 'center', padding: 24 }}><Spin /></div>
                    ) : roomEquipment.length === 0 ? (
                      <Empty description="Нет оборудования в этом помещении" />
                    ) : (
                      <>
                        <div style={{ marginBottom: 8 }}>
                          <Checkbox
                            checked={selectedRoomEquipIds.length === roomEquipment.length}
                            onChange={(e) => setSelectedRoomEquipIds(e.target.checked ? roomEquipment.map(eq => eq.id) : [])}
                          >
                            Выбрать все ({roomEquipment.length})
                          </Checkbox>
                        </div>
                        <List
                          dataSource={roomEquipment}
                          renderItem={(eq: any) => {
                            const eqType = eqTypeMap.get(eq.equipmentTypeCode);
                            const checked = selectedRoomEquipIds.includes(eq.id);
                            return (
                              <List.Item
                                style={{ cursor: 'pointer', padding: '8px 4px' }}
                                onClick={() => {
                                  if (checked) setSelectedRoomEquipIds(selectedRoomEquipIds.filter(id => id !== eq.id));
                                  else setSelectedRoomEquipIds([...selectedRoomEquipIds, eq.id]);
                                }}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
                                  <Checkbox checked={checked} />
                                  <div style={{ flex: 1 }}>
                                    <div style={{ fontWeight: 500 }}>
                                      {eqType?.name || eq.equipmentTypeCode}
                                      {(eq.brand || eq.model) && <span style={{ color: '#666', fontWeight: 400 }}> · {eq.brand}{eq.brand && eq.model ? ' ' : ''}{eq.model}</span>}
                                    </div>
                                    <div style={{ fontSize: 12, color: '#888' }}>
                                      {eq.serialNumber && <span>SN: {eq.serialNumber}</span>}
                                    </div>
                                  </div>
                                </div>
                              </List.Item>
                            );
                          }}
                        />
                        <Button
                          type="primary"
                          block
                          style={{ marginTop: 12 }}
                          disabled={selectedRoomEquipIds.length === 0}
                          loading={addingEquipment}
                          onClick={() => handleAddEquipmentBatch(selectedRoomEquipIds, roomEquipment)}
                        >
                          Добавить {selectedRoomEquipIds.length > 0 ? `(${selectedRoomEquipIds.length})` : ''}
                        </Button>
                      </>
                    )}

                    {/* Оборудование из других помещений и уровня объекта */}
                    {otherRoomsLoading ? (
                      <div style={{ textAlign: 'center', padding: 16 }}><Spin size="small" /></div>
                    ) : otherRoomsEquipment.length > 0 && (
                      <div style={{ marginTop: 16 }}>
                        <div style={{ fontWeight: 500, marginBottom: 8, color: '#666', fontSize: 13 }}>
                          <SyncOutlined style={{ marginRight: 6 }} />Перенести из других помещений / уровня объекта ({otherRoomsEquipment.length}):
                        </div>
                        <List
                          size="small"
                          bordered
                          dataSource={otherRoomsEquipment}
                          renderItem={(eq: any) => {
                            const eqType = eqTypeMap.get(eq.equipmentTypeCode);
                            const roomName = eq.roomType?.name || eq.roomTypeCode || 'Уровень объекта';
                            return (
                              <List.Item style={{ padding: '8px 12px' }}>
                                <div style={{ flex: 1 }}>
                                  <div style={{ fontWeight: 500, fontSize: 13 }}>
                                    {eqType?.name || eq.equipmentTypeCode}
                                    {(eq.brand || eq.model) && <span style={{ color: '#666', fontWeight: 400 }}> · {eq.brand}{eq.brand && eq.model ? ' ' : ''}{eq.model}</span>}
                                  </div>
                                  <div style={{ fontSize: 12, color: '#888' }}>
                                    <EnvironmentOutlined style={{ marginRight: 4 }} />{roomName}
                                    {eq.serialNumber && <span> · SN: {eq.serialNumber}</span>}
                                  </div>
                                </div>
                                <Button
                                  size="small"
                                  type="dashed"
                                  loading={transferringId === eq.id}
                                  disabled={eq.hasPendingProposal}
                                  onClick={() => handleTransferEquipment(eq.id, selectedRoom!)}
                                >
                                  {eq.hasPendingProposal ? <><HourglassOutlined style={{ marginRight: 4 }} />Ожидает</> : <><SyncOutlined style={{ marginRight: 4 }} />Перенести</>}
                                </Button>
                              </List.Item>
                            );
                          }}
                        />
                      </div>
                    )}
                  </>
                )}
              </>
            ),
          },
          {
            key: 'new',
            label: <span><PlusOutlined /> Добавить новое</span>,
            children: (
              <Form form={newTaskForm} layout="vertical" onFinish={handleAddNewTask}>
                <Form.Item name="equipmentTypeId" label="Вид оборудования" rules={[{ required: true, message: 'Выберите вид оборудования' }]}>
                  <Select 
                    placeholder="Выберите..." 
                    options={equipmentTypes.map(e => ({ label: e.name, value: e.id }))}
                    onChange={async (value) => {
                      const eqType = equipmentTypes.find(e => e.id === value);
                      const METER_CODES = ['schetchik_electroshc', 'schetchik_hvs', 'schetchik_gvs', 'meter_gas'];
                      const isMeter = eqType && METER_CODES.includes(eqType.code);
                      
                      // Для счётчиков очищаем serialNumber
                      if (isMeter) {
                        newTaskForm.setFieldsValue({ serialNumber: '' });
                      } else if (visit?.addressId && eqType) {
                        // Для не-счётчиков генерируем и предзаполняем
                        try {
                          const result = await api.generateSerialNumber(visit.addressId, eqType.code);
                          if (result.serialNumber) {
                            newTaskForm.setFieldsValue({ serialNumber: result.serialNumber });
                          }
                        } catch {
                          // Игнорируем ошибки генерации
                        }
                      }
                    }}
                  />
                </Form.Item>
                <Form.Item name="roomTypeId" label="Тип помещения">
                  <Select placeholder="Выберите..." allowClear options={roomTypes.map(r => ({ label: r.name, value: r.id }))} />
                </Form.Item>
                <Form.Item name="comment" label="Комментарий">
                  <Input placeholder="Необязательно" />
                </Form.Item>
                <Form.Item
                  name="brand"
                  label="Производитель"
                  dependencies={['model', 'serialNumber']}
                  rules={[
                    { required: true, message: 'Укажите производителя' },
                    ({ getFieldValue }) => ({
                      validator(_: any, value: string) {
                        if (!value) return Promise.resolve();
                        const fieldErr = getEquipmentFieldError(value, 'Изготовитель');
                        if (fieldErr) return Promise.reject(new Error(fieldErr));
                        const model = getFieldValue('model');
                        const sn = getFieldValue('serialNumber');
                        if (value && model && sn && value.trim().toLowerCase() === model.trim().toLowerCase() && model.trim().toLowerCase() === sn.trim().toLowerCase()) {
                          return Promise.reject(new Error('Изготовитель, модель и серийный номер не могут быть одинаковыми'));
                        }
                        return Promise.resolve();
                      },
                    }),
                  ]}
                >
                  <AutoComplete
                    placeholder="Начните вводить..."
                    options={mfrOptions}
                    onSearch={async (q) => {
                      try {
                        const list = await api.getManufacturersList();
                        const filtered = list.filter((m: any) => m.name.toLowerCase().includes(q.toLowerCase()));
                        setMfrOptions(filtered.map((m: any) => ({ value: m.name, label: m.name })));
                      } catch { setMfrOptions([]); }
                    }}
                    onFocus={async () => {
                      if (mfrOptions.length === 0) {
                        try {
                          const list = await api.getManufacturersList();
                          setMfrOptions(list.map((m: any) => ({ value: m.name, label: m.name })));
                        } catch { /* ignore */ }
                      }
                    }}
                    filterOption={false}
                    allowClear
                  />
                </Form.Item>
                <Form.Item
                  name="model"
                  label="Модель"
                  dependencies={['brand', 'serialNumber']}
                  rules={[
                    { required: true, message: 'Укажите модель' },
                    ({ getFieldValue }) => ({
                      validator(_: any, value: string) {
                        if (!value) return Promise.resolve();
                        const modelErr = getModelError(value);
                        if (modelErr) return Promise.reject(new Error(modelErr));
                        const brand = getFieldValue('brand');
                        const sn = getFieldValue('serialNumber');
                        if (brand && value && sn && brand.trim().toLowerCase() === value.trim().toLowerCase() && value.trim().toLowerCase() === sn.trim().toLowerCase()) {
                          return Promise.reject(new Error('Изготовитель, модель и серийный номер не могут быть одинаковыми'));
                        }
                        return Promise.resolve();
                      },
                    }),
                  ]}
                >
                  <AutoComplete
                    placeholder="Начните вводить..."
                    options={modelOptions}
                    onSearch={async (q) => {
                      const eqTypeId = newTaskForm.getFieldValue('equipmentTypeId');
                      try {
                        const results = await api.searchModels({ equipment_type_id: eqTypeId, query: q });
                        setModelOptions(results.map((m: any) => ({
                          value: m.fullModelName || m.modelName,
                          label: m.fullModelName || `${m.modelName} (${m.manufacturer?.name || ''})`,
                        })));
                      } catch { setModelOptions([]); }
                    }}
                    filterOption={false}
                    allowClear
                  />
                </Form.Item>
                <Form.Item noStyle dependencies={['equipmentTypeId', 'brand', 'model']}>
                  {({ getFieldValue }) => {
                    const eqTypeId = getFieldValue('equipmentTypeId');
                    const eqType = equipmentTypes.find(e => e.id === eqTypeId);
                    const METER_CODES = ['schetchik_electroshc', 'schetchik_hvs', 'schetchik_gvs', 'meter_gas'];
                    const isMeter = eqType && METER_CODES.includes(eqType.code);

                    return (
                      <Form.Item
                        name="serialNumber"
                        label="Серийный номер"
                        rules={[
                          {
                            required: isMeter,
                            message: 'Серийный номер обязателен для приборов учёта'
                          },
                          ({ getFieldValue: gf }) => ({
                            validator(_: any, value: string) {
                              if (!value) return Promise.resolve();
                              const fieldErr = getEquipmentFieldError(value, 'Серийный номер');
                              if (fieldErr) return Promise.reject(new Error(fieldErr));
                              const brand = gf('brand');
                              const model = gf('model');
                              if (brand && model && value && brand.trim().toLowerCase() === model.trim().toLowerCase() && model.trim().toLowerCase() === value.trim().toLowerCase()) {
                                return Promise.reject(new Error('Изготовитель, модель и серийный номер не могут быть одинаковыми'));
                              }
                              return Promise.resolve();
                            },
                          }),
                        ]}
                        extra={!isMeter ? 'Если не указать, будет сгенерирован автоматически' : undefined}
                      >
                        <Input
                          placeholder={isMeter ? 'Введите серийный номер' : 'Обязательно для счётчиков, иначе сгенерируется автоматически'}
                          style={isMeter ? { borderColor: undefined } : undefined}
                        />
                      </Form.Item>
                    );
                  }}
                </Form.Item>
                <Form.Item noStyle dependencies={['equipmentTypeId']}>
                  {({ getFieldValue }) => {
                    const eqTypeId = getFieldValue('equipmentTypeId');
                    const eqType = equipmentTypes.find(e => e.id === eqTypeId);
                    const CLIMATE_CODES = ['splitvn', 'mssvn', 'vrv_vn', 'cond_mobile'];
                    const showCooling = eqType && CLIMATE_CODES.includes(eqType.code);
                    if (!showCooling) return null;
                    return (
                      <Form.Item name="coolingCapacityKw" label="Холодопроизводительность, кВт">
                        <InputNumber min={0} step={0.1} style={{ width: '100%' }} placeholder="Не указано" />
                      </Form.Item>
                    );
                  }}
                </Form.Item>
                <Form.Item>
                  <Checkbox
                    checked={proposeEquipment}
                    onChange={(e) => setProposeEquipment(e.target.checked)}
                  >
                    Добавить в справочник оборудования объекта (на модерацию)
                  </Checkbox>
                </Form.Item>
                <Form.Item>
                  <Button 
                    type="primary" 
                    htmlType="submit" 
                    block
                    loading={addingEquipment}
                  >
                    Добавить
                  </Button>
                </Form.Item>
              </Form>
            ),
          },
          ];

          if (isMobile) {
            return (
              <>
                <Segmented
                  block
                  value={addModalTab}
                  onChange={(val) => setAddModalTab(val as string)}
                  options={tabItems.map(t => ({
                    value: t.key,
                    label: t.key === 'new'
                      ? <span><PlusOutlined /> Новое</span>
                      : 'Помещение'
                  }))}
                  style={{ marginBottom: 12 }}
                />
                {tabItems.find(t => t.key === addModalTab)?.children}
              </>
            );
          }

          return <Tabs activeKey={addModalTab} onChange={setAddModalTab} items={tabItems} />;
        })()}
      </Modal>
    </div>
  );
}
