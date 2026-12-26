/**
 * PULSO — Torre de Control Multi-Gantt en la Nube (Google Drive + Docs + Calendar + Hojas Gantt)
 * Incluye: KDF SHA-256 iterado con sal aleatoria, bloqueo anti-fuerza bruta,
 * sincronización bidireccional con Hojas PROYECTOS GANTT (A:V), creación automática de
 * Google Docs en la carpeta del colegio/empresa, escritura en Google Calendar sin duplicados
 * y clonado de la plantilla maestra de Gantt en 1 clic.
 *
 * PUESTA EN MARCHA / ACTUALIZACIÓN (2 MINUTOS):
 * 1. Abre tu hoja "PULSO_CLOUD_DB_JFB" en Google Sheets.
 * 2. Menú superior: Extensiones -> Apps Script.
 * 3. Reemplaza TODO el código por este archivo y pulsa Guardar.
 * 4. Arriba a la derecha: Implementar -> Gestionar implementaciones -> Editar (icono lápiz)
 *    -> Versión: "Nueva versión" -> Implementar (autoriza Drive, Docs, Sheets y Calendar si lo pide).
 *    (Si es la primera vez: Implementar -> Nueva implementación -> Aplicación web ->
 *    Ejecutar como: "Yo" / Quién tiene acceso: "Cualquier usuario").
 * 5. En Pulso -> botón "Nube", conecta con tu URL /exec y tu Clave Secreta.
 */

const RAW_JSON_SHEET = '_PULSO_JSON';
const READABLE_TASKS_SHEET = 'RESUMEN_TAREAS';
const PIN_HASH_PROP = 'PULSO_PIN_SHA256';
const PIN_SALT_PROP = 'PULSO_PIN_SALT';
const FAIL_COUNT_PROP = 'PULSO_FAIL_COUNT';
const LOCKOUT_UNTIL_PROP = 'PULSO_LOCKOUT_UNTIL_MS';
const REVISION_PROP = 'PULSO_REVISION';
const MASTER_GANTT_ID_PROP = 'PULSO_MASTER_GANTT_ID';
const DEFAULT_MASTER_GANTT_ID = '1xRvxjCVJ961p_SAvdQGHnTRMoSQAgyres6Ucz8BXxvA';
const CHUNK_LENGTH = 40000;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
const GANTT_FIRST_ROW = 5;
const GANTT_LAST_ROW = 204;

function doGet() {
  return jsonOut_({
    ok: true,
    service: 'Pulso Torre de Control Multi-Gantt',
    version: '2.3.0',
    hint: 'Conecta desde la aplicación Pulso usando tu clave secreta.',
  });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  let hasLock = false;
  try {
    lock.waitLock(20000);
    hasLock = true;

    const rawBody = (e && e.postData && e.postData.contents) || '{}';
    const payload = JSON.parse(rawBody);
    const action = String(payload.action || '');
    const pin = String(payload.pin || '').trim();

    if (pin.length < 10) {
      return jsonOut_({
        ok: false,
        error: 'La clave secreta debe tener al menos 10 caracteres.',
      });
    }

    const authCheck = verifyOrInitializeSecret_(pin);
    if (authCheck.lockedOut) {
      return jsonOut_({
        ok: false,
        error: 'Demasiados intentos fallidos. Espera 15 minutos.',
      });
    }
    if (!authCheck.allowed) {
      return jsonOut_({
        ok: false,
        error: 'Clave secreta incorrecta. Acceso denegado.',
      });
    }

    const props = PropertiesService.getScriptProperties();
    const currentRevision = Number(props.getProperty(REVISION_PROP) || '0');

    if (action === 'pull') {
      const savedState = readStateFromSheet_();
      const liveEvents = fetchLiveCalendarEvents_();
      const calendars = listWritableCalendars_();
      let ganttSnapshots = [];
      if (payload.syncGantts !== false && savedState && Array.isArray(savedState.lists)) {
        ganttSnapshots = readAllGanttSnapshotsFromLists_(savedState.lists);
      }
      return jsonOut_({
        ok: true,
        pinInitialized: authCheck.justInitialized,
        revision: currentRevision,
        state: savedState,
        liveEvents: liveEvents,
        calendars: calendars,
        ganttSnapshots: ganttSnapshots,
        syncedAt: new Date().toISOString(),
      });
    }

    if (action === 'push') {
      const incomingState = payload.state;
      if (
        !incomingState ||
        typeof incomingState !== 'object' ||
        !Array.isArray(incomingState.folders) ||
        !Array.isArray(incomingState.lists) ||
        !Array.isArray(incomingState.tasks) ||
        !Array.isArray(incomingState.events) ||
        !Array.isArray(incomingState.playbooks)
      ) {
        return jsonOut_({ ok: false, error: 'Estructura de datos incompleta.' });
      }
      const nextRevision = currentRevision + 1;
      writeStateToSheet_(incomingState);
      props.setProperty(REVISION_PROP, String(nextRevision));
      writeReadableTasksTab_(incomingState);
      const liveEvents = fetchLiveCalendarEvents_();
      const calendars = listWritableCalendars_();
      return jsonOut_({
        ok: true,
        pinInitialized: authCheck.justInitialized,
        revision: nextRevision,
        liveEvents: liveEvents,
        calendars: calendars,
        syncedAt: new Date().toISOString(),
      });
    }

    if (action === 'syncGantts') {
      const schools = Array.isArray(payload.schools) ? payload.schools : [];
      const ganttSnapshots = schools
        .filter(function (s) {
          return s && s.listId && s.ganttSheetUrl;
        })
        .map(function (s) {
          return readGanttSheetSnapshot_(String(s.listId), String(s.ganttSheetUrl));
        });
      return jsonOut_({
        ok: true,
        ganttSnapshots: ganttSnapshots,
        calendars: listWritableCalendars_(),
        liveEvents: fetchLiveCalendarEvents_(),
        syncedAt: new Date().toISOString(),
      });
    }

    if (action === 'executeWorkflow') {
      const wf = payload.workflow || {};
      const results = executeOperationalWorkflow_(wf);
      return jsonOut_({
        ok: true,
        results: results,
        liveEvents: fetchLiveCalendarEvents_(),
        syncedAt: new Date().toISOString(),
      });
    }

    if (action === 'upsertGanttTask') {
      const taskReq = payload.task || {};
      const res = handleUpsertGanttTask_(taskReq);
      return jsonOut_({
        ok: true,
        gantt: res.gantt,
        calendar: res.calendar,
        doc: res.doc,
        liveEvents: fetchLiveCalendarEvents_(),
        syncedAt: new Date().toISOString(),
      });
    }

    if (action === 'provisionSchoolGantt') {
      const req = payload.project || {};
      const provisioned = provisionSchoolGantt_(req);
      return jsonOut_(provisioned);
    }

    if (action === 'moveCalendarEvent') {
      const req = payload.event || {};
      const moved = moveCalendarEvent_(req);
      if (!moved.ok) {
        return jsonOut_(moved);
      }
      return jsonOut_({
        ok: true,
        eventId: moved.eventId,
        calendarId: moved.calendarId,
        liveEvents: fetchLiveCalendarEvents_(),
        syncedAt: new Date().toISOString(),
      });
    }

    if (action === 'syncGoogleTasks') {
      return jsonOut_(syncGoogleTasksWithPulso_(payload));
    }

    // Captura rápida: crea (o reutiliza, si ya existe título + tramo) un evento
    // de Google Calendar sin tocar Hojas Gantt, Docs ni tareas adicionales.
    if (action === 'createCalendarEvent') {
      const req = payload.event || {};
      const created = upsertCalendarEvent_({
        title: req.title,
        date: req.date,
        startTime: req.startTime,
        endTime: req.endTime,
        allDay: Boolean(req.allDay),
        calendarId: req.calendarId || '',
        kind: req.kind || '',
        notes: req.notes || '',
      });
      if (!created || !created.ok) {
        return jsonOut_(created || { ok: false, error: 'No se pudo crear el evento.' });
      }
      return jsonOut_({
        ok: true,
        eventId: created.eventId,
        eventUrl: created.eventUrl,
        calendarId: created.calendarId,
        calendarName: created.calendarName,
        liveEvents: fetchLiveCalendarEvents_(),
        syncedAt: new Date().toISOString(),
      });
    }

    return jsonOut_({ ok: false, error: 'Acción no reconocida: ' + action });
  } catch (err) {
    const msg = err && err.message ? String(err.message) : 'Error procesando sincronización.';
    return jsonOut_({ ok: false, error: msg });
  } finally {
    if (hasLock) {
      lock.releaseLock();
    }
  }
}

/* ============================================================================
 * SEGURIDAD Y AUTENTICACIÓN (KDF SHA-256 + Anti Fuerza Bruta)
 * ========================================================================== */

function bytesToHex_(bytes) {
  return bytes
    .map(function (byteVal) {
      const v = byteVal < 0 ? byteVal + 256 : byteVal;
      return ('0' + v.toString(16)).slice(-2);
    })
    .join('');
}

function computeStretchedHashHex_(secret, salt) {
  let acc = 'pulso_kdf_v2::' + salt + '::' + secret;
  for (let i = 0; i < 600; i += 1) {
    const digest = Utilities.computeDigest(
      Utilities.DigestAlgorithm.SHA_256,
      acc + '::' + i,
      Utilities.Charset.UTF_8
    );
    acc = bytesToHex_(digest);
  }
  return acc;
}

function constantTimeEquals_(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function verifyOrInitializeSecret_(secret) {
  const props = PropertiesService.getScriptProperties();
  const nowMs = Date.now();
  const lockoutUntil = Number(props.getProperty(LOCKOUT_UNTIL_PROP) || '0');
  if (lockoutUntil > nowMs) {
    return { allowed: false, lockedOut: true, justInitialized: false };
  }

  let salt = props.getProperty(PIN_SALT_PROP);
  const storedHash = props.getProperty(PIN_HASH_PROP);

  if (!storedHash || !salt) {
    salt = Utilities.getUuid();
    const initialHash = computeStretchedHashHex_(secret, salt);
    props.setProperties({
      PULSO_PIN_SALT: salt,
      PULSO_PIN_SHA256: initialHash,
      PULSO_FAIL_COUNT: '0',
      PULSO_LOCKOUT_UNTIL_MS: '0',
    });
    return { allowed: true, lockedOut: false, justInitialized: true };
  }

  const candidateHash = computeStretchedHashHex_(secret, salt);
  if (constantTimeEquals_(storedHash, candidateHash)) {
    props.setProperties({
      PULSO_FAIL_COUNT: '0',
      PULSO_LOCKOUT_UNTIL_MS: '0',
    });
    return { allowed: true, lockedOut: false, justInitialized: false };
  }

  const fails = Number(props.getProperty(FAIL_COUNT_PROP) || '0') + 1;
  if (fails >= MAX_FAILED_ATTEMPTS) {
    props.setProperties({
      PULSO_FAIL_COUNT: '0',
      PULSO_LOCKOUT_UNTIL_MS: String(nowMs + LOCKOUT_WINDOW_MS),
    });
  } else {
    props.setProperty(FAIL_COUNT_PROP, String(fails));
  }
  return { allowed: false, lockedOut: false, justInitialized: false };
}

/* ============================================================================
 * PERSISTENCIA EN HOJA PULSO_CLOUD_DB_JFB
 * ========================================================================== */

function getOrCreateSheet_(name) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
  }
  return sh;
}

function readStateFromSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(RAW_JSON_SHEET);
  if (!sh || sh.getLastRow() < 1) {
    return null;
  }
  const rows = sh.getRange(1, 1, sh.getLastRow(), 1).getValues();
  const joined = rows
    .map(function (r) {
      return String(r[0] || '');
    })
    .join('');
  if (!joined.trim()) {
    return null;
  }
  const decodedBytes = Utilities.base64DecodeWebSafe(joined.trim());
  const jsonStr = Utilities.newBlob(decodedBytes).getDataAsString('UTF-8');
  return JSON.parse(jsonStr);
}

function writeStateToSheet_(stateObj) {
  const sh = getOrCreateSheet_(RAW_JSON_SHEET);
  const oldLastRow = sh.getLastRow();
  const jsonBytes = Utilities.newBlob(
    JSON.stringify(stateObj),
    'application/json'
  ).getBytes();
  const b64 = Utilities.base64EncodeWebSafe(jsonBytes);

  const rows = [];
  for (let i = 0; i < b64.length; i += CHUNK_LENGTH) {
    rows.push([b64.slice(i, i + CHUNK_LENGTH)]);
  }
  if (rows.length === 0) {
    rows.push(['']);
  }

  const targetRange = sh.getRange(1, 1, rows.length, 1);
  targetRange.setNumberFormat('@');
  targetRange.setValues(rows);

  if (oldLastRow > rows.length) {
    sh.getRange(rows.length + 1, 1, oldLastRow - rows.length, 1).clearContent();
  }
  sh.hideSheet();
}

function writeReadableTasksTab_(stateObj) {
  const sh = getOrCreateSheet_(READABLE_TASKS_SHEET);
  const oldLastRow = sh.getLastRow();
  const listMap = {};
  (stateObj.lists || []).forEach(function (l) {
    listMap[l.id] = l.name;
  });

  const rows = [
    [
      'Colegio / Empresa',
      'ID Gantt',
      'Estado',
      'Prioridad',
      'Tarea',
      'Inicio',
      'Vencimiento',
      'Horario',
      'Responsable / Espera',
      'Avance',
      'Documento',
    ],
  ];

  (stateObj.tasks || []).forEach(function (t) {
    rows.push([
      String(listMap[t.listId] || t.listId),
      String(t.ganttTaskId || ''),
      t.completed ? 'Completada' : String(t.section || ''),
      String(t.priority || ''),
      String(t.title || ''),
      String(t.startDate || ''),
      String(t.dueDate || ''),
      t.startTime && t.endTime ? t.startTime + '-' + t.endTime : '',
      String(t.waitingOn || t.ganttResponsible || ''),
      String(t.completed ? 100 : t.progressPct || 0) + '%',
      String(t.docUrl || ''),
    ]);
  });

  const range = sh.getRange(1, 1, rows.length, rows[0].length);
  range.setNumberFormat('@');
  range.setValues(rows);

  if (oldLastRow > rows.length) {
    sh.getRange(rows.length + 1, 1, oldLastRow - rows.length, rows[0].length).clearContent();
  }
}

/* ============================================================================
 * GOOGLE CALENDAR: LECTURA, LISTADO Y ESCRITURA SIN DUPLICADOS
 * ========================================================================== */

function listWritableCalendars_() {
  try {
    const defaultCal = CalendarApp.getDefaultCalendar();
    const defaultId = defaultCal ? defaultCal.getId() : '';
    const allCals = CalendarApp.getAllCalendars();
    const result = [];
    const seen = {};

    allCals.forEach(function (cal) {
      const id = cal.getId();
      if (!id || seen[id]) return;
      const name = String(cal.getName() || id);
      const lower = name.toLowerCase();
      if (lower.indexOf('holiday') >= 0 || lower.indexOf('festivo') >= 0 || id.indexOf('#holiday@') >= 0) {
        return;
      }
      seen[id] = true;
      result.push({
        id: id,
        name: name,
        isPrimary: id === defaultId,
      });
    });

    return result;
  } catch (e) {
    return [];
  }
}

function buildCalendarEventLink_(eventId, calId) {
  if (!eventId || !calId) return '';
  try {
    const cleanEvId = String(eventId).replace(/@google\.com$/i, '');
    const raw = cleanEvId + ' ' + String(calId);
    const encoded = Utilities.base64EncodeWebSafe(Utilities.newBlob(raw).getBytes()).replace(/=+$/, '');
    return 'https://www.google.com/calendar/event?eid=' + encoded;
  } catch (e) {
    return '';
  }
}

function parseDateTimeInTz_(dateIso, hhmm) {
  const parts = String(dateIso || '').split('-');
  if (parts.length !== 3) return null;
  const y = Number(parts[0]);
  const m = Number(parts[1]) - 1;
  const d = Number(parts[2]);
  const tParts = String(hhmm || '09:00').split(':');
  const hh = Number(tParts[0] || 9);
  const mm = Number(tParts[1] || 0);
  return new Date(y, m, d, hh, mm, 0, 0);
}

function parseCleanGuests_(rawGuests) {
  if (!rawGuests) return [];
  return String(rawGuests)
    .split(/[,;\n]+/)
    .map(function (s) {
      return s.trim();
    })
    .filter(function (s) {
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
    });
}

function upsertCalendarEvent_(opts) {
  try {
    const requestedId = String(opts.calendarId || '').trim();
    let cal = requestedId ? CalendarApp.getCalendarById(requestedId) : null;
    if (!cal) {
      cal = CalendarApp.getDefaultCalendar();
    }
    if (!cal) {
      return { ok: false, error: 'No se encontró ningún calendario disponible.' };
    }

    const startDt = parseDateTimeInTz_(opts.date, opts.startTime || '09:00');
    let endDt = parseDateTimeInTz_(opts.date, opts.endTime || '10:00');
    if (!startDt || !endDt) {
      return { ok: false, error: 'Fecha u horario inválido para Google Calendar.' };
    }
    if (endDt.getTime() <= startDt.getTime()) {
      endDt = new Date(startDt.getTime() + 60 * 60 * 1000);
    }
    const allDay = Boolean(opts.allDay);

    const prefix = opts.schoolName ? '[' + opts.schoolName + '] ' : '';
    const rawTitle = String(opts.title || 'Sesión de trabajo').trim();
    const fullTitle = rawTitle.indexOf('[') === 0 ? rawTitle : prefix + rawTitle;

    const descLines = [];
    if (opts.schoolName) descLines.push('🏫 Entidad: ' + opts.schoolName);
    if (opts.projectName) descLines.push('📁 Proyecto: ' + opts.projectName);
    if (opts.kind) descLines.push('🏷 Tipo: ' + opts.kind);
    if (opts.responsible) descLines.push('👤 Responsable: ' + opts.responsible);
    if (opts.notes) descLines.push('\n📋 Orden del día / Notas:\n' + String(opts.notes).trim());
    if (opts.docUrl) descLines.push('\n📄 Documento / Acta: ' + opts.docUrl);
    if (opts.ganttSheetUrl) descLines.push('📊 Hoja Gantt: ' + opts.ganttSheetUrl);
    const description = descLines.join('\n');

    const guests = parseCleanGuests_(opts.guests);
    let event = null;
    const existingId = String(opts.existingCalendarEventId || '').trim();
    if (existingId) {
      try {
        event = cal.getEventById(existingId);
      } catch (e) {
        event = null;
      }
    }

    // Idempotent duplicate guard: reuse existing event with identical title and slot
    if (!event) {
      try {
        const normTarget = fullTitle.toLowerCase().replace(/\s+/g, ' ').trim();
        const searchStart = allDay ? parseDateTimeInTz_(opts.date, '00:00') : startDt;
        const searchEnd = allDay
          ? new Date(searchStart.getTime() + 24 * 60 * 60 * 1000)
          : endDt;
        const searchTz = Session.getScriptTimeZone() || 'Europe/Madrid';
        const sameSlotEvents = cal.getEvents(searchStart, searchEnd);
        for (let idx = 0; idx < sameSlotEvents.length; idx += 1) {
          const cand = sameSlotEvents[idx];
          const candTitle = String(cand.getTitle() || '').toLowerCase().replace(/\s+/g, ' ').trim();
          if (allDay) {
            const candDate = Utilities.formatDate(
              cand.getStartTime(), searchTz, 'yyyy-MM-dd'
            );
            if (cand.isAllDayEvent() && candTitle === normTarget && candDate === opts.date) {
              event = cand;
              break;
            }
            continue;
          }
          const startDiff = Math.abs(cand.getStartTime().getTime() - startDt.getTime());
          const endDiff = Math.abs(cand.getEndTime().getTime() - endDt.getTime());
          if (candTitle === normTarget && startDiff < 60000 && endDiff < 60000) {
            event = cand;
            break;
          }
        }
      } catch (e) {
        // Proceed with creation if lookup fails
      }
    }

    if (event) {
      event.setTitle(fullTitle);
      if (allDay) {
        try {
          event.setAllDayDate(startDt);
        } catch (e) {
          event.setTime(startDt, endDt);
        }
      } else {
        event.setTime(startDt, endDt);
      }
      event.setDescription(description);
      guests.forEach(function (email) {
        try {
          event.addGuest(email);
        } catch (e) {
          // Ignore duplicate or invalid guest gracefully
        }
      });
    } else {
      const createOpts = { description: description };
      if (guests.length > 0) {
        createOpts.guests = guests.join(',');
        createOpts.sendInvites = true;
      }
      event = allDay
        ? cal.createAllDayEvent(fullTitle, startDt, createOpts)
        : cal.createEvent(fullTitle, startDt, endDt, createOpts);
    }

    const eventId = event.getId();
    const calId = cal.getId();
    return {
      ok: true,
      eventId: eventId,
      eventUrl: buildCalendarEventLink_(eventId, calId),
      calendarId: calId,
      calendarName: cal.getName(),
    };
  } catch (err) {
    return {
      ok: false,
      error: 'Error en Calendar: ' + (err && err.message ? err.message : String(err)),
    };
  }
}

function moveCalendarEvent_(req) {
  try {
    const nextDate = String(req.date || '').trim();
    const originalDate = String(req.originalDate || nextDate).trim();
    const startTime = String(req.startTime || '').trim();
    const endTime = String(req.endTime || '').trim();
    const targetTitle = String(req.title || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const requestedCalId = String(req.calendarId || '').trim();

    let rawEventId = String(req.rawEventId || '').trim();
    if (!rawEventId) {
      const composite = String(req.eventId || '').trim();
      const withoutPrefix = composite.indexOf('gcal-') === 0 ? composite.slice(5) : composite;
      rawEventId = withoutPrefix.replace(/-\d{4}-\d{2}-\d{2}$/, '');
    }

    const startDt = parseDateTimeInTz_(nextDate, startTime);
    const endDt = parseDateTimeInTz_(nextDate, endTime);
    if (!startDt || !endDt || endDt.getTime() <= startDt.getTime()) {
      return { ok: false, error: 'Horario destino inválido.' };
    }

    const calendarsToTry = [];
    if (requestedCalId) {
      const directCal = CalendarApp.getCalendarById(requestedCalId);
      if (directCal) calendarsToTry.push(directCal);
    }
    const allCals = CalendarApp.getAllCalendars();
    allCals.forEach(function (c) {
      if (!requestedCalId || c.getId() !== requestedCalId) {
        calendarsToTry.push(c);
      }
    });

    const origDayStart = parseDateTimeInTz_(originalDate, '00:00');
    const origDayEnd = parseDateTimeInTz_(originalDate, '23:59');

    for (let i = 0; i < calendarsToTry.length; i += 1) {
      const cal = calendarsToTry[i];
      let ev = null;
      if (rawEventId) {
        try {
          ev = cal.getEventById(rawEventId);
        } catch (e) {
          ev = null;
        }
      }
      if (!ev && origDayStart && origDayEnd) {
        try {
          const dayEvs = cal.getEvents(origDayStart, origDayEnd);
          for (let j = 0; j < dayEvs.length; j += 1) {
            const cand = dayEvs[j];
            const candId = String(cand.getId() || '');
            const candTitle = String(cand.getTitle() || '').trim().toLowerCase().replace(/\s+/g, ' ');
            if (
              (rawEventId && candId === rawEventId) ||
              (targetTitle && candTitle === targetTitle)
            ) {
              ev = cand;
              break;
            }
          }
        } catch (e) {
          ev = null;
        }
      }

      if (ev) {
        ev.setTime(startDt, endDt);
        return {
          ok: true,
          eventId: ev.getId(),
          calendarId: cal.getId(),
        };
      }
    }

    return {
      ok: false,
      error: 'No se encontró el evento en tus calendarios editables de Google Calendar.',
    };
  } catch (err) {
    return {
      ok: false,
      error: 'Error moviendo evento en Calendar: ' + (err && err.message ? err.message : String(err)),
    };
  }
}

function fetchLiveCalendarEvents_() {
  try {
    const now = new Date();
    const from = new Date(now.getTime() - 7 * 24 * 3600 * 1000);
    const until = new Date(now.getTime() + 45 * 24 * 3600 * 1000);
    const tz = Session.getScriptTimeZone() || 'Europe/Madrid';
    const result = [];
    const seen = {};

    const calendars = CalendarApp.getAllCalendars();
    calendars.forEach(function (cal) {
      const calName = (cal.getName() || '').toLowerCase();
      if (calName.indexOf('holiday') >= 0 || calName.indexOf('festivo') >= 0) {
        return;
      }
      const isCrece =
        calName.indexOf('crece') >= 0 || calName.indexOf('delafuente') >= 0;
      const source = isCrece ? 'crece-edu' : 'gmail-personal';
      const calId = cal.getId();

      let events = [];
      try {
        events = cal.getEvents(from, until);
      } catch (e) {
        events = [];
      }

      events.forEach(function (ev) {
        const title = (ev.getTitle() || '').trim();
        if (!title || title.indexOf('🎯 [FOCO]') === 0) {
          return;
        }
        const isAllDay = ev.isAllDayEvent();
        const startDt = ev.getStartTime();
        const endDt = ev.getEndTime();
        const dateIso = Utilities.formatDate(startDt, tz, 'yyyy-MM-dd');
        const startTime = isAllDay
          ? '09:00'
          : Utilities.formatDate(startDt, tz, 'HH:mm');
        const rawEnd = isAllDay
          ? '10:00'
          : Utilities.formatDate(endDt, tz, 'HH:mm');
        const endTime = rawEnd > startTime ? rawEnd : '23:59';
        const rawEventId = ev.getId();
        const id = 'gcal-' + rawEventId + '-' + dateIso;
        if (seen[id]) return;
        seen[id] = true;

        result.push({
          id: id,
          rawEventId: rawEventId,
          calendarId: calId,
          isAllDay: isAllDay,
          title: title,
          source: source,
          date: dateIso,
          startTime: startTime,
          endTime: endTime,
        });
      });
    });

    return result;
  } catch (e) {
    return [];
  }
}

/* ============================================================================
 * GOOGLE TASKS: SINCRONIZACIÓN BIDIRECCIONAL (servicio avanzado "Tasks")
 * Activa en el editor: Servicios (+) → Google Tasks API → Añadir.
 * ========================================================================== */

function googleTasksReady_() {
  try {
    return typeof Tasks !== 'undefined' && !!Tasks.Tasklists && !!Tasks.Tasks;
  } catch (e) {
    return false;
  }
}

function toMillis_(value) {
  const t = Date.parse(String(value || ''));
  return isNaN(t) ? 0 : t;
}

function buildGoogleTasksSnapshot_() {
  const lists = [];
  let listToken = '';
  for (let guard = 0; guard < 100; guard += 1) {
    const opts = { maxResults: 100 };
    if (listToken) opts.pageToken = listToken;
    const res = Tasks.Tasklists.list(opts);
    const items = (res && res.items) || [];
    items.forEach(function (l) {
      const id = String((l && l.id) || '');
      if (id) lists.push({ id: id, title: String((l && l.title) || '') });
    });
    listToken = String((res && res.nextPageToken) || '');
    if (!listToken) break;
  }

  const tasks = [];
  lists.forEach(function (list) {
    let taskToken = '';
    for (let guard = 0; guard < 200; guard += 1) {
      const opts = { maxResults: 100, showCompleted: true, showHidden: true };
      if (taskToken) opts.pageToken = taskToken;
      const res = Tasks.Tasks.list(list.id, opts);
      const items = (res && res.items) || [];
      items.forEach(function (t) {
        if (!t || t.deleted || !t.id) return;
        let dueDate = '';
        if (t.due) dueDate = String(t.due).slice(0, 10);
        tasks.push({
          id: String(t.id),
          listId: list.id,
          title: String(t.title || ''),
          notes: String(t.notes || ''),
          dueDate: dueDate,
          completed: t.status === 'completed',
          updatedAt: String(t.updated || t.completed || '')
        });
      });
      taskToken = String((res && res.nextPageToken) || '');
      if (!taskToken) break;
    }
  });
  return { lists: lists, tasks: tasks };
}

function ensurePulsoTaskList_(lists) {
  for (let i = 0; i < lists.length; i += 1) {
    if (String(lists[i].title || '').trim().toLowerCase() === 'pulso') return lists[i].id;
  }
  const created = Tasks.Tasklists.insert({ title: 'Pulso' });
  const id = String(created.id || '');
  lists.push({ id: id, title: 'Pulso' });
  return id;
}

function syncGoogleTasksWithPulso_(payload) {
  if (!googleTasksReady_()) {
    return {
      ok: false,
      available: false,
      error: 'Google Tasks no está activado. En Apps Script: Servicios (+) → Google Tasks API → Añadir; luego guarda e implementa una nueva versión.'
    };
  }

  try {
    const snapshotBefore = buildGoogleTasksSnapshot_();
    const listTitleById = {};
    snapshotBefore.lists.forEach(function (l) { listTitleById[l.id] = l.title; });
    const byGoogleId = {};
    snapshotBefore.tasks.forEach(function (t) { byGoogleId[t.id] = t; });

    const localTasks = Array.isArray(payload.tasks) ? payload.tasks : [];
    const errors = [];
    const links = [];
    let created = 0;
    let updated = 0;
    let skipped = 0;
    let deleted = 0;

    // 1) Tareas ya enlazadas: la que haya cambiado más recientemente manda.
    localTasks.forEach(function (lt) {
      if (!lt || !lt.localId) return;
      const gtId = lt.googleTaskId ? String(lt.googleTaskId) : '';
      if (!gtId) return;
      const remote = byGoogleId[gtId];
      if (!remote) return; // ya no existe en Google Tasks: no resucitar

      if (toMillis_(remote.updatedAt) > toMillis_(lt.updatedAt)) {
        skipped += 1;
        return;
      }

      const localTitle = String(lt.title || '').slice(0, 1024);
      const localNotes = String(lt.notes || '');
      const localDue = lt.dueDate ? String(lt.dueDate) : '';
      const localCompleted = Boolean(lt.completed);
      const unchanged =
        localTitle === remote.title &&
        localNotes === remote.notes &&
        localDue === (remote.dueDate || '') &&
        localCompleted === Boolean(remote.completed);
      if (unchanged) return;

      try {
        const patch = {
          title: localTitle,
          notes: localNotes,
          status: localCompleted ? 'completed' : 'needsAction',
          due: localDue ? localDue + 'T00:00:00.000Z' : null
        };
        Tasks.Tasks.patch(patch, remote.listId, gtId);
        updated += 1;
        links.push({
          localId: String(lt.localId),
          googleTaskId: gtId,
          googleTaskListId: remote.listId,
          googleTaskListName: listTitleById[remote.listId] || 'Google Tasks'
        });
      } catch (e) {
        errors.push('Actualizar tarea: ' + (e && e.message ? e.message : String(e)));
      }
    });

    // 2) Borrados hechos en Pulso (tombstones confirmados).
    const deletedKeys = [];
    const tomb = Array.isArray(payload.deletedGoogleTaskKeys) ? payload.deletedGoogleTaskKeys : [];
    tomb.forEach(function (key) {
      const parts = String(key).split('::');
      if (parts.length < 2) return;
      const listId = parts[0];
      const taskId = parts.slice(1).join('::');
      try {
        Tasks.Tasks.remove(listId, taskId);
        deleted += 1;
        deletedKeys.push(String(key));
      } catch (e) {
        errors.push('Borrar tarea: ' + (e && e.message ? e.message : String(e)));
      }
    });

    // 3) Tareas nuevas de Pulso -> lista "Pulso" de Google Tasks.
    let pulsoListId = '';
    localTasks.forEach(function (lt) {
      if (!lt || !lt.localId) return;
      if (lt.googleTaskId) return;
      if (String(lt.itemType || 'task') !== 'task') return;
      if (lt.completed) return;
      const title = String(lt.title || '').trim();
      if (!title) return;

      if (!pulsoListId) pulsoListId = ensurePulsoTaskList_(snapshotBefore.lists);
      const dueDate = lt.dueDate ? String(lt.dueDate) : '';

      // Si ya existe una tarea idéntica en la lista Pulso (respuesta perdida), reutilizarla.
      const candidate = snapshotBefore.tasks.find(function (t) {
        return t.listId === pulsoListId && t.title === title && (t.dueDate || '') === dueDate;
      });
      if (candidate && !candidate.completed) {
        links.push({
          localId: String(lt.localId),
          googleTaskId: candidate.id,
          googleTaskListId: candidate.listId,
          googleTaskListName: listTitleById[pulsoListId] || 'Pulso'
        });
        return;
      }

      try {
        const resource = {
          title: title.slice(0, 1024),
          notes: String(lt.notes || ''),
          status: 'needsAction'
        };
        if (dueDate) resource.due = dueDate + 'T00:00:00.000Z';
        const newTask = Tasks.Tasks.insert(resource, pulsoListId);
        const newId = String(newTask.id || '');
        created += 1;
        links.push({
          localId: String(lt.localId),
          googleTaskId: newId,
          googleTaskListId: pulsoListId,
          googleTaskListName: listTitleById[pulsoListId] || 'Pulso'
        });
        // Evita duplicar si hay otra tarea local con el mismo título y fecha.
        snapshotBefore.tasks.push({
          id: newId, listId: pulsoListId, title: resource.title,
          notes: resource.notes, dueDate: dueDate,
          completed: false, updatedAt: String(newTask.updated || '')
        });
      } catch (e) {
        errors.push('Crear tarea: ' + (e && e.message ? e.message : String(e)));
      }
    });

    const snapshotAfter = buildGoogleTasksSnapshot_();
    return {
      ok: true,
      available: true,
      snapshot: { available: true, lists: snapshotAfter.lists, tasks: snapshotAfter.tasks },
      links: links,
      applied: { created: created, updated: updated, skipped: skipped, deleted: deleted },
      deletedKeys: deletedKeys,
      errors: errors,
      syncedAt: new Date().toISOString()
    };
  } catch (err) {
    return {
      ok: false,
      available: true,
      error: 'Error sincronizando Google Tasks: ' + (err && err.message ? err.message : String(err))
    };
  }
}

/* ============================================================================
 * GOOGLE DRIVE / DOCS: CARPETAS Y DOCUMENTOS OPERATIVOS
 * ========================================================================== */

function extractDriveId_(url, kind) {
  const s = String(url || '').trim();
  if (!s) return '';
  let m = null;
  if (kind === 'sheet') {
    m = /\/spreadsheets\/d\/([A-Za-z0-9_-]{10,})/.exec(s);
  } else if (kind === 'folder') {
    m = /\/folders\/([A-Za-z0-9_-]{10,})/.exec(s);
  }
  return m ? m[1] : '';
}

function getOrCreateRootFolder_(folderName) {
  const iter = DriveApp.getFoldersByName(folderName);
  if (iter.hasNext()) {
    return iter.next();
  }
  return DriveApp.createFolder(folderName);
}

function resolveTargetDriveFolder_(driveFolderUrl, fallbackName) {
  const folderId = extractDriveId_(driveFolderUrl, 'folder');
  if (folderId) {
    try {
      return DriveApp.getFolderById(folderId);
    } catch (e) {
      // Fall back to default folder if folderId is inaccessible
    }
  }
  return getOrCreateRootFolder_(fallbackName || 'PULSO_DOCS');
}

function createDriveDocument_(opts) {
  try {
    const folder = resolveTargetDriveFolder_(opts.driveFolderUrl, 'PULSO_DOCS');
    const datePrefix = String(opts.date || Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'Europe/Madrid', 'yyyy-MM-dd'));
    const template = String(opts.docTemplate || 'acta_reunion');
    const prefixLabel = template === 'acta_reunion' ? 'Acta' : 'Doc';
    const cleanSchool = String(opts.schoolName || 'General').replace(/[\\/:*?"<>|]/g, '').trim();
    const cleanTitle = String(opts.title || 'Reunión').replace(/[\\/:*?"<>|]/g, '').trim();
    const docTitle = datePrefix + '_' + prefixLabel + '_' + cleanSchool + '_' + cleanTitle;

    const doc = DocumentApp.create(docTitle);
    const body = doc.getBody();
    body.clear();

    const h1 = body.appendParagraph(
      (template === 'acta_reunion' ? 'ORDEN DEL DÍA Y ACTA · ' : 'DOCUMENTO DE TRABAJO · ') +
        cleanSchool
    );
    h1.setHeading(DocumentApp.ParagraphHeading.HEADING1);

    body.appendParagraph('Sesión / Acción: ' + cleanTitle);
    body.appendParagraph(
      'Fecha: ' +
        datePrefix +
        (opts.startTime && opts.endTime ? ' · Horario: ' + opts.startTime + ' - ' + opts.endTime : '')
    );
    if (opts.projectName) {
      body.appendParagraph('Proyecto / Área: ' + opts.projectName);
    }
    if (opts.responsible) {
      body.appendParagraph('Responsable: ' + opts.responsible);
    }
    if (opts.ganttSheetUrl) {
      body.appendParagraph('Hoja de control Gantt: ' + opts.ganttSheetUrl);
    }

    if (template === 'acta_reunion') {
      body.appendParagraph('1. Orden del día y preparación').setHeading(DocumentApp.ParagraphHeading.HEADING2);
      body.appendParagraph(String(opts.notes || '').trim() || '- Revisión del estado de proyectos en el Gantt\n- Prioridades inmediatas\n- Próximos pasos y responsables');

      body.appendParagraph('2. Notas y puntos tratados').setHeading(DocumentApp.ParagraphHeading.HEADING2);
      body.appendParagraph(' ');

      body.appendParagraph('3. Acuerdos y próximos pasos (sincronizables con Gantt)').setHeading(DocumentApp.ParagraphHeading.HEADING2);
      body.appendTable([
        ['Acción / Entregable', 'Responsable', 'Fecha objetivo', 'Estado'],
        ['', '', '', 'Pendiente'],
        ['', '', '', 'Pendiente'],
        ['', '', '', 'Pendiente'],
      ]);
    } else {
      body.appendParagraph('1. Objetivo y alcance').setHeading(DocumentApp.ParagraphHeading.HEADING2);
      body.appendParagraph(String(opts.notes || '').trim() || 'Describe aquí el objetivo del entregable.');

      body.appendParagraph('2. Desarrollo').setHeading(DocumentApp.ParagraphHeading.HEADING2);
      body.appendParagraph(' ');

      body.appendParagraph('3. Revisión y entrega').setHeading(DocumentApp.ParagraphHeading.HEADING2);
      body.appendParagraph('- Validado por: \n- Fecha de entrega: ');
    }

    doc.saveAndClose();

    const file = DriveApp.getFileById(doc.getId());
    file.moveTo(folder);

    return {
      ok: true,
      docId: doc.getId(),
      docUrl: doc.getUrl(),
      docTitle: docTitle,
      folderUrl: folder.getUrl(),
    };
  } catch (err) {
    return {
      ok: false,
      error: 'Error creando documento en Drive: ' + (err && err.message ? err.message : String(err)),
    };
  }
}

/* ============================================================================
 * MODELO GANTT (PROYECTOS GANTT): LECTURA, ESCRITURA Y CLONADO DE PLANTILLA
 * ========================================================================== */

function formatCellDateIso_(val, tz) {
  if (!val) return null;
  if (val instanceof Date && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, tz, 'yyyy-MM-dd');
  }
  const str = String(val).trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (iso) return str;
  const es = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(str);
  if (es) {
    return es[3] + '-' + ('0' + es[2]).slice(-2) + '-' + ('0' + es[1]).slice(-2);
  }
  return null;
}

function formatCellTimeHhmm_(val, tz) {
  if (!val) return null;
  if (val instanceof Date && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, tz, 'HH:mm');
  }
  const str = String(val).trim();
  const m = /^(\d{1,2}):(\d{2})/.exec(str);
  if (m) {
    return ('0' + m[1]).slice(-2) + ':' + m[2];
  }
  return null;
}

function parseProgressPct_(val) {
  if (typeof val === 'number' && !isNaN(val)) {
    return val <= 1 ? Math.round(val * 100) : Math.round(val);
  }
  const num = Number(String(val || '0').replace('%', '').replace(',', '.').trim());
  if (isNaN(num)) return 0;
  return num <= 1 && String(val).indexOf('%') < 0 ? Math.round(num * 100) : Math.round(num);
}

function extractDocUrlFromText_(text) {
  const m = /https:\/\/docs\.google\.com\/document\/d\/[A-Za-z0-9_-]+[^\s)]*/.exec(String(text || ''));
  return m ? m[0] : null;
}

function readAllGanttSnapshotsFromLists_(lists) {
  const out = [];
  (lists || []).forEach(function (list) {
    if (!list || !list.ganttSheetUrl || list.isArchived) return;
    out.push(readGanttSheetSnapshot_(String(list.id), String(list.ganttSheetUrl)));
  });
  return out;
}

function readGanttSheetSnapshot_(listId, sheetUrl) {
  const sheetId = extractDriveId_(sheetUrl, 'sheet');
  if (!sheetId) {
    return {
      listId: listId,
      sheetId: '',
      sheetUrl: sheetUrl,
      projects: [],
      responsibles: [],
      tasks: [],
      error: 'URL de Hoja Gantt inválida.',
    };
  }
  try {
    const ss = SpreadsheetApp.openById(sheetId);
    const shTareas = ss.getSheetByName('TAREAS');
    if (!shTareas) {
      return {
        listId: listId,
        sheetId: sheetId,
        sheetUrl: ss.getUrl(),
        projects: [],
        responsibles: [],
        tasks: [],
        error: 'La hoja no contiene pestaña TAREAS.',
      };
    }

    const tz = ss.getSpreadsheetTimeZone() || 'Europe/Madrid';
    const maxCols = Math.min(22, Math.max(14, shTareas.getMaxColumns()));
    const totalRows = GANTT_LAST_ROW - GANTT_FIRST_ROW + 1;
    const values = shTareas.getRange(GANTT_FIRST_ROW, 1, totalRows, maxCols).getValues();

    const tasks = [];
    const projSet = {};
    const respSet = {};

    for (let i = 0; i < values.length; i += 1) {
      const row = values[i];
      const title = String(row[2] || '').trim();
      if (!title) continue;
      const rowIndex = GANTT_FIRST_ROW + i;
      const ganttTaskId =
        String(row[0] || '').trim() || 'T-' + ('000' + (rowIndex - 4)).slice(-3);
      const project = String(row[1] || '').trim();
      const responsible = String(row[3] || '').trim();
      const status = String(row[4] || 'No iniciada').trim();
      const priority = String(row[5] || 'Media').trim();
      const days = Math.max(1, parseInt(row[6], 10) || 1);
      const startDate = formatCellDateIso_(row[7], tz);
      const startTime = formatCellTimeHhmm_(row[8], tz);
      const dueDate = formatCellDateIso_(row[9], tz) || startDate;
      const endTime = formatCellTimeHhmm_(row[10], tz);
      const progressPct = parseProgressPct_(row[11]);
      const calendarEventId = maxCols >= 16 ? String(row[15] || '').trim() || null : null;
      const calendarEventUrl = maxCols >= 17 ? String(row[16] || '').trim() || null : null;
      const phase = maxCols >= 18 ? String(row[17] || '').trim() : '';
      const type = maxCols >= 19 ? String(row[18] || '').trim() : '';
      const notes = maxCols >= 20 ? String(row[19] || '').trim() : '';

      if (project) projSet[project] = true;
      if (responsible) respSet[responsible] = true;

      tasks.push({
        ganttTaskId: ganttTaskId,
        rowIndex: rowIndex,
        project: project,
        title: title,
        responsible: responsible,
        status: status,
        priority: priority,
        days: days,
        startDate: startDate,
        dueDate: dueDate,
        startTime: startTime,
        endTime: endTime,
        progressPct: progressPct,
        phase: phase,
        type: type,
        notes: notes,
        calendarEventId: calendarEventId,
        calendarEventUrl: calendarEventUrl,
        docUrl: extractDocUrlFromText_(notes),
      });
    }

    // Read LISTAS!I5:J100 and EQUIPO!B5:B60 for dropdown suggestions
    const shListas = ss.getSheetByName('LISTAS');
    if (shListas) {
      const listaVals = shListas.getRange(5, 9, 96, 2).getValues();
      listaVals.forEach(function (r) {
        const p = String(r[0] || '').trim();
        const resp = String(r[1] || '').trim();
        if (p) projSet[p] = true;
        if (resp) respSet[resp] = true;
      });
    }
    const shEquipo = ss.getSheetByName('EQUIPO');
    if (shEquipo && shEquipo.getLastRow() >= 5) {
      const eqVals = shEquipo.getRange(5, 2, Math.min(55, shEquipo.getLastRow() - 4), 1).getValues();
      eqVals.forEach(function (r) {
        const name = String(r[0] || '').trim();
        if (name) respSet[name] = true;
      });
    }

    return {
      listId: listId,
      sheetId: sheetId,
      sheetUrl: ss.getUrl(),
      projects: Object.keys(projSet),
      responsibles: Object.keys(respSet),
      tasks: tasks,
    };
  } catch (err) {
    return {
      listId: listId,
      sheetId: sheetId,
      sheetUrl: sheetUrl,
      projects: [],
      responsibles: [],
      tasks: [],
      error: 'No se pudo leer el Gantt: ' + (err && err.message ? err.message : String(err)),
    };
  }
}

function getFormulaArgSeparator_(ss) {
  const locale = String(ss.getSpreadsheetLocale() || 'es_ES').toLowerCase();
  return locale.indexOf('en') === 0 ? ',' : ';';
}

function buildGanttRowValues_(rowNum, sep, item, numCols) {
  const fId = '=IF(C' + rowNum + '=""' + sep + '""' + sep + '"T-"&TEXT(ROW()-4' + sep + '"000"))';
  const fVenc =
    '=IF(OR(H' +
    rowNum +
    '=""' +
    sep +
    'G' +
    rowNum +
    '="")' +
    sep +
    '""' +
    sep +
    'WORKDAY.INTL(H' +
    rowNum +
    '-1' +
    sep +
    'MAX(1' +
    sep +
    'G' +
    rowNum +
    ')' +
    sep +
    '1' +
    sep +
    'LISTAS!$O$5:$O$100))';
  const fEstCal =
    '=IF(C' +
    rowNum +
    '=""' +
    sep +
    '""' +
    sep +
    'IF(N' +
    rowNum +
    '<>"Sí"' +
    sep +
    '"No solicitado"' +
    sep +
    'IF(OR(H' +
    rowNum +
    '=""' +
    sep +
    'J' +
    rowNum +
    '="")' +
    sep +
    '"Revisar fechas"' +
    sep +
    'IF(P' +
    rowNum +
    '<>""' +
    sep +
    '"Sincronizado"' +
    sep +
    '"Pendiente"))))';

  const startDateObj = parseDateTimeInTz_(item.startDate, '00:00') || new Date();
  const status = String(item.status || 'En curso');
  let progDecimal = Number(item.progressPct || 0) / 100;
  if (status === 'Completada') progDecimal = 1;
  if (progDecimal < 0) progDecimal = 0;
  if (progDecimal > 1) progDecimal = 1;

  const fullRow = [
    fId,
    String(item.project || 'Todos los proyectos').trim(),
    String(item.title || '').trim(),
    String(item.responsible || 'Julián de La Fuente').trim(),
    status,
    String(item.priority || 'Media').trim(),
    Math.max(1, parseInt(item.days, 10) || 1),
    startDateObj,
    String(item.startTime || '').trim(),
    fVenc,
    String(item.endTime || '').trim(),
    progDecimal,
    String(item.dependency || '').trim(),
    item.syncCalendar ? 'Sí' : 'No',
    fEstCal,
    String(item.calendarEventId || '').trim(),
    String(item.calendarEventUrl || '').trim(),
    String(item.phase || 'Ejecución').trim(),
    String(item.type || 'Tarea').trim(),
    String(item.notes || '').trim(),
    String(item.alcanceCalendar || 'Solo mío').trim(),
    String(item.guests || '').trim(),
  ];

  return fullRow.slice(0, numCols);
}

function upsertRowsInGanttSheet_(sheetUrl, items) {
  const sheetId = extractDriveId_(sheetUrl, 'sheet');
  if (!sheetId) {
    return { ok: false, error: 'URL de Hoja Gantt inválida.' };
  }
  try {
    const ss = SpreadsheetApp.openById(sheetId);
    const shTareas = ss.getSheetByName('TAREAS');
    if (!shTareas) {
      return { ok: false, error: 'La hoja destino no tiene pestaña TAREAS.' };
    }

    const sep = getFormulaArgSeparator_(ss);
    const numCols = Math.min(22, Math.max(20, shTareas.getMaxColumns()));
    const totalRows = GANTT_LAST_ROW - GANTT_FIRST_ROW + 1;
    const existingGrid = shTareas.getRange(GANTT_FIRST_ROW, 1, totalRows, 3).getValues();

    const idToRow = {};
    const occupied = {};
    for (let i = 0; i < existingGrid.length; i += 1) {
      const rNum = GANTT_FIRST_ROW + i;
      const existingId = String(existingGrid[i][0] || '').trim();
      const existingTitle = String(existingGrid[i][2] || '').trim();
      if (existingTitle) {
        occupied[rNum] = true;
        if (existingId) {
          idToRow[existingId] = rNum;
        }
      }
    }

    const findNextFreeRow = function () {
      for (let r = GANTT_FIRST_ROW; r <= GANTT_LAST_ROW; r += 1) {
        if (!occupied[r]) {
          occupied[r] = true;
          return r;
        }
      }
      return -1;
    };

    const rowsAdded = [];
    (items || []).forEach(function (item) {
      if (!item || !String(item.title || '').trim()) return;
      let targetRow = -1;
      if (item.ganttTaskId && idToRow[item.ganttTaskId]) {
        targetRow = idToRow[item.ganttTaskId];
      } else if (
        item.ganttRowIndex &&
        Number(item.ganttRowIndex) >= GANTT_FIRST_ROW &&
        Number(item.ganttRowIndex) <= GANTT_LAST_ROW
      ) {
        targetRow = Number(item.ganttRowIndex);
        occupied[targetRow] = true;
      } else {
        targetRow = findNextFreeRow();
      }
      if (targetRow === -1) {
        throw new Error('La hoja TAREAS alcanzó el límite de 200 filas.');
      }

      const rowVals = buildGanttRowValues_(targetRow, sep, item, numCols);
      shTareas.getRange(targetRow, 1, 1, numCols).setValues([rowVals]);
      shTareas.getRange(targetRow, 7).setNumberFormat('0');
      shTareas.getRange(targetRow, 8).setNumberFormat('dd/mm/yyyy');
      shTareas.getRange(targetRow, 10).setNumberFormat('dd/mm/yyyy');
      shTareas.getRange(targetRow, 12).setNumberFormat('0%');

      const computedId = 'T-' + ('000' + (targetRow - 4)).slice(-3);
      rowsAdded.push({
        ganttTaskId: computedId,
        rowIndex: targetRow,
        title: String(item.title).trim(),
      });
    });

    SpreadsheetApp.flush();

    return {
      ok: true,
      sheetId: sheetId,
      sheetUrl: ss.getUrl(),
      rowsAdded: rowsAdded,
    };
  } catch (err) {
    return {
      ok: false,
      error: 'Error escribiendo en Hoja Gantt: ' + (err && err.message ? err.message : String(err)),
    };
  }
}

function provisionSchoolGantt_(req) {
  const props = PropertiesService.getScriptProperties();
  const templateId =
    String(props.getProperty(MASTER_GANTT_ID_PROP) || '').trim() || DEFAULT_MASTER_GANTT_ID;
  const projectName = String(req.name || '').trim();
  if (!projectName) {
    return { ok: false, error: 'Indica el nombre del colegio o empresa.' };
  }

  const folder = resolveTargetDriveFolder_(req.driveFolderUrl, 'PULSO_GANTT');
  const tz = Session.getScriptTimeZone() || 'Europe/Madrid';
  const ymd = Utilities.formatDate(new Date(), tz, 'yyyyMMdd');
  const cleanName = projectName.replace(/[\\/:*?"<>|]/g, '').trim();
  const fileName = ymd + '_PROYECTOS GANTT_' + cleanName.toUpperCase();

  const templateFile = DriveApp.getFileById(templateId);
  const copyFile = templateFile.makeCopy(fileName, folder);
  const ss = SpreadsheetApp.openById(copyFile.getId());
  const shTareas = ss.getSheetByName('TAREAS');
  if (shTareas) {
    shTareas.getRange('A1').setValue('GESTIÓN DE TAREAS Y PROYECTOS · ' + cleanName.toUpperCase());
    shTareas.getRange('B2').setValue(cleanName.toUpperCase());
  }

  return {
    ok: true,
    sheetId: copyFile.getId(),
    sheetUrl: ss.getUrl(),
    sheetName: fileName,
    folderUrl: folder.getUrl(),
    syncedAt: new Date().toISOString(),
  };
}

/* ============================================================================
 * ORQUESTADOR DE FLUJO OPERATIVO (DOC + CALENDAR + GANTT)
 * ========================================================================== */

function executeOperationalWorkflow_(wf) {
  let docRes = { ok: true, skipped: true };
  if (wf.createDoc) {
    docRes = createDriveDocument_({
      schoolName: wf.schoolName,
      projectName: wf.projectName,
      title: wf.title,
      date: wf.date,
      startTime: wf.startTime,
      endTime: wf.endTime,
      responsible: wf.responsible,
      notes: wf.notes,
      driveFolderUrl: wf.driveFolderUrl,
      ganttSheetUrl: wf.ganttSheetUrl,
      docTemplate: wf.docTemplate || 'acta_reunion',
    });
  }

  let calRes = { ok: true, skipped: true };
  if (wf.createCalendarEvent) {
    calRes = upsertCalendarEvent_({
      schoolName: wf.schoolName,
      projectName: wf.projectName,
      title: wf.title,
      kind: wf.kind || 'Reunión',
      date: wf.date,
      startTime: wf.startTime,
      endTime: wf.endTime,
      responsible: wf.responsible,
      notes: wf.notes,
      docUrl: docRes.ok && docRes.docUrl ? docRes.docUrl : '',
      ganttSheetUrl: wf.ganttSheetUrl,
      calendarId: wf.calendarId,
      guests: wf.guests,
      existingCalendarEventId: wf.existingCalendarEventId,
    });
  }

  let ganttRes = { ok: true, skipped: true };
  if (wf.pushToGantt && wf.ganttSheetUrl) {
    const notesWithDoc = [
      String(wf.notes || '').trim(),
      docRes.ok && docRes.docUrl ? 'Documento: ' + docRes.docUrl : '',
    ]
      .filter(Boolean)
      .join('\n');

    const rowsToWrite = [
      {
        project: wf.projectName || 'Todos los proyectos',
        title: wf.title,
        responsible: wf.responsible || 'Julián de La Fuente',
        status: 'En curso',
        priority: wf.priority || 'Alta',
        days: wf.days || 1,
        startDate: wf.date,
        startTime: wf.startTime || '',
        endTime: wf.endTime || '',
        progressPct: 0,
        phase: wf.phase || 'Ejecución',
        type: wf.kind || 'Reunión',
        notes: notesWithDoc,
        syncCalendar: Boolean(wf.createCalendarEvent),
        calendarEventId: calRes.ok && calRes.eventId ? calRes.eventId : '',
        calendarEventUrl: calRes.ok && calRes.eventUrl ? calRes.eventUrl : '',
        guests: wf.guests || '',
      },
    ];

    if (Array.isArray(wf.extraGanttTasks)) {
      wf.extraGanttTasks.forEach(function (extra) {
        if (!extra || !String(extra.title || '').trim()) return;
        rowsToWrite.push({
          project: extra.project || wf.projectName || 'Todos los proyectos',
          title: extra.title,
          responsible: extra.responsible || wf.responsible || 'Julián de La Fuente',
          status: 'No iniciada',
          priority: extra.priority || 'Media',
          days: extra.days || 1,
          startDate: extra.startDate || wf.date,
          startTime: '',
          endTime: '',
          progressPct: 0,
          phase: extra.phase || 'Seguimiento',
          type: extra.type || 'Tarea',
          notes: extra.notes || (docRes.ok && docRes.docUrl ? 'Origen: ' + docRes.docUrl : ''),
          syncCalendar: false,
          calendarEventId: '',
          calendarEventUrl: '',
          guests: '',
        });
      });
    }

    ganttRes = upsertRowsInGanttSheet_(wf.ganttSheetUrl, rowsToWrite);
  }

  return {
    doc: docRes,
    calendar: calRes,
    gantt: ganttRes,
  };
}

function handleUpsertGanttTask_(req) {
  let docRes = { ok: true, skipped: true };
  if (req.createDoc) {
    docRes = createDriveDocument_({
      schoolName: req.schoolName,
      projectName: req.project,
      title: req.title,
      date: req.startDate,
      startTime: req.startTime,
      endTime: req.endTime,
      responsible: req.responsible,
      notes: req.notes,
      driveFolderUrl: req.driveFolderUrl,
      ganttSheetUrl: req.ganttSheetUrl,
      docTemplate: req.docTemplate || 'documento_trabajo',
    });
  }

  let calRes = { ok: true, skipped: true };
  if (req.syncCalendar && req.startDate) {
    calRes = upsertCalendarEvent_({
      schoolName: req.schoolName,
      projectName: req.project,
      title: req.title,
      kind: req.type || 'Tarea',
      date: req.startDate,
      startTime: req.startTime || '09:00',
      endTime: req.endTime || '10:00',
      responsible: req.responsible,
      notes: req.notes,
      docUrl: docRes.ok && docRes.docUrl ? docRes.docUrl : '',
      ganttSheetUrl: req.ganttSheetUrl,
      calendarId: req.calendarId,
      guests: '',
      existingCalendarEventId: req.existingCalendarEventId || '',
    });
  }

  let ganttRes = { ok: true, skipped: true };
  if (req.ganttSheetUrl) {
    const mergedNotes = [
      String(req.notes || '').trim(),
      docRes.ok && docRes.docUrl && String(req.notes || '').indexOf(docRes.docUrl) < 0
        ? 'Documento: ' + docRes.docUrl
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    ganttRes = upsertRowsInGanttSheet_(req.ganttSheetUrl, [
      {
        ganttTaskId: req.ganttTaskId || '',
        ganttRowIndex: req.ganttRowIndex || null,
        project: req.project || 'Todos los proyectos',
        title: req.title,
        responsible: req.responsible || 'Julián de La Fuente',
        status: req.status || 'En curso',
        priority: req.priority || 'Media',
        days: req.days || 1,
        startDate: req.startDate,
        startTime: req.startTime || '',
        endTime: req.endTime || '',
        progressPct: req.progressPct || 0,
        phase: req.phase || 'Ejecución',
        type: req.type || 'Tarea',
        notes: mergedNotes,
        syncCalendar: Boolean(req.syncCalendar || calRes.eventId),
        calendarEventId:
          calRes.ok && calRes.eventId
            ? calRes.eventId
            : String(req.existingCalendarEventId || ''),
        calendarEventUrl: calRes.ok && calRes.eventUrl ? calRes.eventUrl : '',
      },
    ]);
  }

  return {
    gantt: ganttRes,
    calendar: calRes,
    doc: docRes,
  };
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}
