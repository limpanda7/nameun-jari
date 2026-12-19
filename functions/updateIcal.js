const admin = require('firebase-admin');
const ical = require('node-ical');
const fetch = require('node-fetch');

// Firebase Admin 초기화 (이미 초기화되어 있다면 건너뛰기)
if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.firestore();

const STATUS_COLLECTION = 'ical_sync_status';
const FAILURE_THRESHOLD = 3;
const NOTIFICATION_CLAIM_TTL_MS = 10 * 60 * 1000;

/**
 * iCal 데이터를 Firestore에 저장
 * @param {string} url - iCal URL
 * @param {string} target - 'forest', 'blon', 'on_off'
 */
const updateIcal = async (url, target) => {
  const collectionName = `${target}_ical`;

  try {
    // iCal 데이터 가져오기
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`iCal fetch failed: ${response.status} ${response.statusText}`);
    }

    const icalText = await response.text();
    const res = ical.parseICS(icalText);

    if (!res || Object.keys(res).length === 0) {
      console.error(`iCal error: iCal response is empty for ${target}`);
      throw new Error('iCal response is empty');
    }

    const values = [];

    for (const key of Object.keys(res)) {
      const event = res[key];

      if (event.type !== 'VEVENT') continue;

      const { uid, start, end, summary, description } = event;

      if (start && end) {
        let reservationId = null;
        if (description) {
          const regex = /Reservation URL: https:\/\/www\.airbnb\.com\/hosting\/reservations\/details\/(\w+)/;
          const match = description.match(regex);
          if (match && match.length > 1) {
            reservationId = match[1];
          }
        }

        // 날짜 형식 변환 (YYYY-MM-DD)
        const startDt = new Date(start).toISOString().split('T')[0];
        const endDt = new Date(end).toISOString().split('T')[0];
        const phoneLastDigits = description ? description.slice(-4) : null;
        const status = summary && summary.startsWith('Airbnb') ? 'Not available' : (summary || 'Not available');

        values.push({
          uid: uid || key,
          start_dt: startDt,
          end_dt: endDt,
          status: status,
          reservation_id: reservationId || null,
          phone_last_digits: phoneLastDigits || null,
          updated_at: admin.firestore.FieldValue.serverTimestamp()
        });
      }
    }

    // 기존 데이터 백업 (선택사항 - 로깅용)
    const existingDocs = await db.collection(collectionName).get();
    const backupCount = existingDocs.size;
    console.log(`Backup: ${backupCount} records from ${collectionName}`);

    // 기존 문서 삭제
    const deletePromises = [];
    existingDocs.forEach((doc) => {
      deletePromises.push(doc.ref.delete());
    });
    await Promise.all(deletePromises);
    console.log(`Deleted ${backupCount} records from ${collectionName}`);

    // 새로운 데이터 삽입 (Firestore batch는 최대 500개까지)
    if (values.length > 0) {
      // 500개씩 나누어서 처리
      const batchSize = 500;
      for (let i = 0; i < values.length; i += batchSize) {
        const batch = db.batch();
        const batchValues = values.slice(i, i + batchSize);

        batchValues.forEach((value) => {
          const docRef = db.collection(collectionName).doc();
          batch.set(docRef, value);
        });

        await batch.commit();
        console.log(`Inserted batch ${Math.floor(i / batchSize) + 1}: ${batchValues.length} records`);
      }
      console.log(`Inserted total ${values.length} records into ${collectionName}`);
    } else {
      console.log(`No records to insert for ${collectionName}`);
    }

    // 변경사항 로깅
    const deletedCount = backupCount - values.length;
    if (deletedCount > 0) {
      console.log(`Deleted ${deletedCount} cancelled reservations from ${collectionName}`);
    }

    // 에러 카운트 리셋
    const shouldSendRecovery = await recordIcalSuccess(target);
    if (shouldSendRecovery) {
      await sendRecoveryNotification(target);
    }

  } catch (e) {
    console.error(`❌ updateIcal failed for ${target}: ${e.message}`);
    console.error(e);
    await recordIcalFailure(target, e.message);
    throw e;
  }
};

/**
 * 텔레그램 알림 발송 (telegramWebhook과 동일한 방식)
 */
const getChatId = (target) => {
  if (target === 'forest') return process.env.TELEGRAM_CHAT_ID_FOREST?.trim();
  if (target === 'blon') return process.env.TELEGRAM_CHAT_ID_BLON?.trim();
  return process.env.TELEGRAM_CHAT_ID?.trim();
};

const sendTelegramMessage = async (target, text) => {
  const token = process.env.TELEGRAM_TOKEN?.trim();
  const chatId = getChatId(target);
  if (!token || !chatId) {
    throw new Error('Telegram configuration is missing for ' + target);
  }

  const response = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text })
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error('Telegram sendMessage failed: ' + (result.description || response.statusText));
  }
};

const recordIcalFailure = async (target, errorMessage) => {
  const statusRef = db.collection(STATUS_COLLECTION).doc(target);
  const now = Date.now();
  const shouldSendAlert = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(statusRef);
    const previous = snapshot.exists ? snapshot.data() : {};
    const consecutiveFailures = (previous.consecutiveFailures || 0) + 1;
    const alertPending = Boolean(previous.failureAlertPending) || consecutiveFailures >= FAILURE_THRESHOLD;
    const claimTime = previous.failureAlertClaimedAt?.toMillis?.() || 0;
    const canClaim = alertPending && now - claimTime >= NOTIFICATION_CLAIM_TTL_MS;

    transaction.set(statusRef, {
      status: consecutiveFailures >= FAILURE_THRESHOLD ? 'down' : 'degraded',
      consecutiveFailures,
      lastAttemptAt: admin.firestore.FieldValue.serverTimestamp(),
      lastError: errorMessage,
      failureAlertPending: alertPending,
      failureAlertClaimedAt: canClaim ? admin.firestore.Timestamp.fromMillis(now) : previous.failureAlertClaimedAt || null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return canClaim;
  });

  if (!shouldSendAlert) return;

  try {
    await sendTelegramMessage(target, '⚠️ iCal 동기화 실패\n' + target + ': ' + errorMessage);
    await statusRef.set({
      failureAlertSent: true,
      failureAlertPending: false,
      failureAlertSentAt: admin.firestore.FieldValue.serverTimestamp(),
      failureAlertClaimedAt: admin.firestore.FieldValue.delete()
    }, { merge: true });
    console.log('iCal failure alert sent for ' + target);
  } catch (notificationError) {
    await statusRef.set({
      failureAlertClaimedAt: admin.firestore.Timestamp.fromMillis(0)
    }, { merge: true });
    console.error('Failed to send iCal failure alert for ' + target + ':', notificationError);
  }
};

const recordIcalSuccess = async (target) => {
  const statusRef = db.collection(STATUS_COLLECTION).doc(target);
  const now = Date.now();
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(statusRef);
    const previous = snapshot.exists ? snapshot.data() : {};
    const recoveredFromAlertedOutage = previous.status === 'down' && previous.failureAlertSent === true;
    const recoveryAlertPending = Boolean(previous.recoveryAlertPending) || recoveredFromAlertedOutage;
    const claimTime = previous.recoveryAlertClaimedAt?.toMillis?.() || 0;
    const shouldSendRecovery = recoveryAlertPending && now - claimTime >= NOTIFICATION_CLAIM_TTL_MS;

    transaction.set(statusRef, {
      status: 'healthy',
      consecutiveFailures: 0,
      lastAttemptAt: admin.firestore.FieldValue.serverTimestamp(),
      lastSuccessAt: admin.firestore.FieldValue.serverTimestamp(),
      lastError: null,
      failureAlertSent: false,
      failureAlertPending: false,
      failureAlertClaimedAt: admin.firestore.FieldValue.delete(),
      recoveryAlertPending,
      recoveryAlertClaimedAt: shouldSendRecovery
        ? admin.firestore.Timestamp.fromMillis(now)
        : previous.recoveryAlertClaimedAt || null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return shouldSendRecovery;
  });
};

const sendRecoveryNotification = async (target) => {
  const statusRef = db.collection(STATUS_COLLECTION).doc(target);
  try {
    await sendTelegramMessage(target, '✅ iCal 동기화 복구\n' + target + ' 캘린더 동기화가 정상적으로 완료되었습니다.');
    await statusRef.set({
      recoveryAlertPending: false,
      recoveryAlertSentAt: admin.firestore.FieldValue.serverTimestamp(),
      recoveryAlertClaimedAt: admin.firestore.FieldValue.delete()
    }, { merge: true });
    console.log('iCal recovery alert sent for ' + target);
  } catch (notificationError) {
    await statusRef.set({
      recoveryAlertClaimedAt: admin.firestore.Timestamp.fromMillis(0)
    }, { merge: true });
    console.error('Failed to send iCal recovery alert for ' + target + ':', notificationError);
  }
};

module.exports = { updateIcal };

