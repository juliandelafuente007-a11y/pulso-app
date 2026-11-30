/**
 * PULSO — Backend en la Nube Endurecido (Google Drive + Google Calendar en vivo)
 * Incluye: KDF SHA-256 iterado con sal aleatoria, bloqueo anti-fuerza bruta,
 * almacenamiento Base64 inmune a fórmulas y lectura segura de Google Calendar.
 *
 * PUESTA EN MARCHA (2 MINUTOS):
 * 1. Abre tu hoja "PULSO_CLOUD_DB_JFB" en Google Sheets.
 * 2. Menú superior: Extensiones -> Apps Script.
 * 3. Borra el código de ejemplo, pega TODO este archivo y pulsa Guardar.
 * 4. Arriba a la derecha: Implementar -> Nueva implementación:
 *    - Tipo: "Aplicación web"
 *    - Ejecutar como: "Yo"
 *    - Quién tiene acceso: "Cualquier usuario" (protegido por tu Clave Secreta + bloqueo anti-intentos)
 * 5. Autoriza permisos (Sheets y Calendar) y copia la URL terminada en /exec.
 * 6. En Pulso -> botón "Activar nube", pega la URL /exec y tu Clave Secreta (mín. 10 caracteres).
 */

const RAW_JSON_SHEET = '_PULSO_JSON';
const READABLE_TASKS_SHEET = 'RESUMEN_TAREAS';
const PIN_HASH_PROP = 'PULSO_PIN_SHA256';
const PIN_SALT_PROP = 'PULSO_PIN_SALT';
const FAIL_COUNT_PROP = 'PULSO_FAIL_COUNT';
const LOCKOUT_UNTIL_PROP = 'PULSO_LOCKOUT_UNTIL_MS';
const REVISION_PROP = 'PULSO_REVISION';
const CHUNK_LENGTH = 40000;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;

function doGet() {
  return jsonOut_({
    ok: true,
    service: 'Pulso Cloud Sync',
    hint: 'Conecta desde la aplicación Pulso usando tu clave secreta.',
  });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  let hasLock = false;
  try {
    lock.waitLock(15000);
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
      return jsonOut_({
        ok: true,
        pinInitialized: authCheck.justInitialized,
        revision: currentRevision,
        state: savedState,
        liveEvents: liveEvents,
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
      return jsonOut_({
        ok: true,
        pinInitialized: authCheck.justInitialized,
        revision: nextRevision,
        liveEvents: liveEvents,
        syncedAt: new Date().toISOString(),
      });
    }

    return jsonOut_({ ok: false, error: 'Acción no reconocida.' });
  } catch (err) {
    return jsonOut_({ ok: false, error: 'Error procesando sincronización.' });
  } finally {
    if (hasLock) {
      lock.releaseLock();
    }
  }
}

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
      'Colegio / Lista',
      'Estado',
      'Prioridad',
      'Tarea',
      'Inicio',
      'Vencimiento',
      'Horario',
      'Esperando a',
      'Avance',
    ],
  ];

  (stateObj.tasks || []).forEach(function (t) {
    rows.push([
      String(listMap[t.listId] || t.listId),
      t.completed ? 'Completada' : String(t.section || ''),
      String(t.priority || ''),
      String(t.title || ''),
      String(t.startDate || ''),
      String(t.dueDate || ''),
      t.startTime && t.endTime ? t.startTime + '-' + t.endTime : '',
      String(t.waitingOn || ''),
      String(t.completed ? 100 : t.progressPct || 0) + '%',
    ]);
  });

  const range = sh.getRange(1, 1, rows.length, rows[0].length);
  range.setNumberFormat('@');
  range.setValues(rows);

  if (oldLastRow > rows.length) {
    sh.getRange(rows.length + 1, 1, oldLastRow - rows.length, rows[0].length).clearContent();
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
        const startDt = ev.getStartTime();
        const endDt = ev.getEndTime();
        const dateIso = Utilities.formatDate(startDt, tz, 'yyyy-MM-dd');
        const startTime = ev.isAllDayEvent()
          ? '09:00'
          : Utilities.formatDate(startDt, tz, 'HH:mm');
        const rawEnd = ev.isAllDayEvent()
          ? '10:00'
          : Utilities.formatDate(endDt, tz, 'HH:mm');
        const endTime = rawEnd > startTime ? rawEnd : '23:59';
        const id = 'gcal-' + ev.getId() + '-' + dateIso;
        if (seen[id]) return;
        seen[id] = true;

        result.push({
          id: id,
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

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}
