'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  PRINCIPAL_COOKIE_NAME,
  createRequestPrincipalService,
  principalOwnerKey,
} = require('../../server/security/request-principal');
const { readOrCreatePrincipalSecret } = require('../../server/security/principal-secret');

function makeTempFile() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-principal-secret-'));
  return { directory, file: path.join(directory, 'secret') };
}

async function testGeneratedPrincipalSecretIsReusedAcrossStarts() {
  const temp = makeTempFile();
  try {
    const first = readOrCreatePrincipalSecret(temp.file);
    const second = readOrCreatePrincipalSecret(temp.file);
    assert.strictEqual(first, second, 'a restart must reuse the persisted installation secret');
    assert.ok(Buffer.byteLength(first, 'utf8') >= 32);
  } finally {
    fs.rmSync(temp.directory, { recursive: true, force: true });
  }
}

async function testPrincipalCookieSurvivesServiceRestartWithSecretFile() {
  const temp = makeTempFile();
  try {
    const now = () => 2000000000000;
    const first = createRequestPrincipalService({ secretFile: temp.file, now });
    const issued = first.resolveRequest({ headers: {} });
    const token = issued.cookie.split(';')[0].slice(PRINCIPAL_COOKIE_NAME.length + 1);

    const second = createRequestPrincipalService({ secretFile: temp.file, now });
    const resolved = second.resolveRequest({
      headers: { cookie: PRINCIPAL_COOKIE_NAME + '=' + token },
    });

    assert.strictEqual(resolved.issued, false, 'the persisted secret must keep the browser cookie valid');
    assert.deepStrictEqual(principalOwnerKey(resolved.principal), principalOwnerKey(issued.principal));
  } finally {
    fs.rmSync(temp.directory, { recursive: true, force: true });
  }
}

module.exports = [
  testGeneratedPrincipalSecretIsReusedAcrossStarts,
  testPrincipalCookieSurvivesServiceRestartWithSecretFile,
];
