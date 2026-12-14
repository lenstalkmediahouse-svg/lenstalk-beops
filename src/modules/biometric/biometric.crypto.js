const crypto = require('crypto');
const { BiometricAgent, BiometricNonce } = require('./biometric.models');

let ephemeralDevKey = null;

/**
 * Resolves 32-byte AES-256-GCM master key for server-side biometric HMAC secret encryption.
 * Production REQUIRES process.env.BIOMETRIC_MASTER_KEY; non-production uses process-local fallback if unset.
 */
function resolveMasterKey() {
  const raw = process.env.BIOMETRIC_MASTER_KEY;
  if (!raw || !raw.trim()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('BIOMETRIC_MASTER_KEY is not configured in production environment.');
    }
    if (!ephemeralDevKey) {
      ephemeralDevKey = crypto.createHash('sha256').update('lenstalk-dev-ephemeral-biometric-key').digest();
    }
    return ephemeralDevKey;
  }

  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const b64 = Buffer.from(trimmed, 'base64');
  if (b64.length === 32 && b64.toString('base64') === trimmed) {
    return b64;
  }
  return crypto.createHash('sha256').update(trimmed, 'utf8').digest();
}

function encryptSecret(plaintext) {
  if (!plaintext) throw new Error('Cannot encrypt empty secret.');
  const key = resolveMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    ct: ct.toString('hex'),
  };
}

function decryptSecret(encBox) {
  if (!encBox || !encBox.iv || !encBox.tag || !encBox.ct) {
    throw new Error('Malformed encrypted HMAC secret envelope.');
  }
  const key = resolveMasterKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(encBox.iv, 'hex'));
  decipher.setAuthTag(Buffer.from(encBox.tag, 'hex'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(encBox.ct, 'hex')),
    decipher.final(),
  ]);
  return plain.toString('utf8');
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || ''), 'utf8').digest('hex');
}

function computeBodySha256Hex(rawBuffer) {
  return crypto.createHash('sha256').update(rawBuffer || Buffer.alloc(0)).digest('hex');
}

function computeAgentHmac(secret, method, pathAndQuery, timestampUtc, nonce, rawBuffer) {
  const bodySha = computeBodySha256Hex(rawBuffer);
  const canonical = `${String(method).toUpperCase()}\n${pathAndQuery}\n${timestampUtc}\n${nonce}\n${bodySha}`;
  return crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
}

/**
 * Express middleware verifying HMAC-SHA256 + timestamp replay window (±300s) + atomic nonce uniqueness.
 * Expects raw request bytes preserved on req.rawBody (set via express.json verify hook).
 */
async function authenticateBiometricAgent(req, res, next) {
  try {
    const agentId = req.headers['x-lenstalk-agent-id'];
    const deviceSerial = req.headers['x-lenstalk-device-serial'];
    const timestamp = req.headers['x-lenstalk-timestamp'];
    const nonce = req.headers['x-lenstalk-nonce'];
    const signature = req.headers['x-lenstalk-signature'];

    if (!agentId || !deviceSerial || !timestamp || !nonce || !signature) {
      return res.status(401).json({ success: false, message: 'Missing required agent authentication headers.' });
    }

    if (!/^[a-fA-F0-9]{16,128}$/.test(String(nonce)) || !/^[a-fA-F0-9]{64}$/.test(String(signature))) {
      return res.status(401).json({ success: false, message: 'Malformed nonce or signature header.' });
    }

    const parsedMs = Date.parse(String(timestamp));
    if (!Number.isFinite(parsedMs) || Math.abs(Date.now() - parsedMs) > 300 * 1000) {
      return res.status(401).json({ success: false, message: 'TIMESTAMP_OUT_OF_WINDOW' });
    }

    const agent = await BiometricAgent.findOne({ agentId: String(agentId).trim(), isArchived: false })
      .select('+hmacSecretEnc.iv +hmacSecretEnc.tag +hmacSecretEnc.ct');

    if (!agent || agent.status !== 'ACTIVE') {
      return res.status(401).json({ success: false, message: 'AGENT_REVOKED_OR_UNKNOWN' });
    }

    if (agent.deviceSerial !== String(deviceSerial).trim()) {
      return res.status(401).json({ success: false, message: 'DEVICE_SERIAL_MISMATCH' });
    }

    const secret = decryptSecret(agent.hmacSecretEnc);
    const rawBody = req.rawBody !== undefined ? req.rawBody : Buffer.from(JSON.stringify(req.body || {}), 'utf8');
    const expectedSig = computeAgentHmac(secret, req.method, req.originalUrl, timestamp, nonce, rawBody);

    const expectedBuf = Buffer.from(expectedSig, 'hex');
    const providedBuf = Buffer.from(String(signature).toLowerCase(), 'hex');
    if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
      return res.status(401).json({ success: false, message: 'INVALID_HMAC_SIGNATURE' });
    }

    // Consume nonce atomically AFTER signature verification so unauthenticated noise cannot poison valid nonces
    try {
      await BiometricNonce.create({ agentId: agent.agentId, nonce: String(nonce).toLowerCase() });
    } catch (err) {
      if (err && err.code === 11000) {
        return res.status(401).json({ success: false, message: 'REPLAY_NONCE_REJECTED' });
      }
      throw err;
    }

    req.biometricAgent = agent;
    next();
  } catch (err) {
    return res.status(401).json({ success: false, message: err.message || 'Agent authentication failed.' });
  }
}

module.exports = {
  encryptSecret,
  decryptSecret,
  hashToken,
  computeBodySha256Hex,
  computeAgentHmac,
  authenticateBiometricAgent,
};
