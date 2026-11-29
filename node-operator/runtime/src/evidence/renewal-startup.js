'use strict';

const path = require('node:path');

const {
  resolveSelectedSession
} = require('./renewal-session-store');

function selectStartupSessions({
  directory,
  tier,
  env = process.env
}) {
  const root = path.resolve(directory);

  if (tier !== 'Operator' && tier !== 'Validator') {
    throw new Error('Unsupported node tier');
  }

  const validatorEnv = { ...env };

  if (tier === 'Operator') {
    const selected = resolveSelectedSession({
      directory: root,
      tier,
      defaultAuthorizationPath:
        env.CRYLONEXUS_OPERATOR_AUTHORIZATION_FILE ||
        path.join(root, 'authorization.json'),
      defaultSigningKeyPath:
        env.CRYLONEXUS_OPERATOR_SIGNING_KEY_FILE ||
        path.join(root, 'signing-key')
    });

    if (process.platform === 'win32' && selected.selected) {
      throw new Error(
        'Windows renewal recovery requires verified ACL enforcement'
      );
    }

    return Object.freeze({
      operator: selected.selected ? selected : null,
      validator: null,
      validatorEnv
    });
  }

  const selected = resolveSelectedSession({
    directory: root,
    tier,
    defaultAuthorizationPath:
      env.CRYLONEXUS_VALIDATOR_REWARD_APPROVAL_AUTHORIZATION_FILE ||
      path.join(
        root,
        'validator-reward-approval-authorization.json'
      ),
    defaultSigningKeyPath:
      env.CRYLONEXUS_VALIDATOR_SESSION_KEY_FILE ||
      path.join(root, 'validator-session.key')
  });

  if (process.platform === 'win32' && selected.selected) {
    throw new Error(
      'Windows renewal recovery requires verified ACL enforcement'
    );
  }

  if (selected.selected) {
    validatorEnv
      .CRYLONEXUS_VALIDATOR_REWARD_APPROVAL_AUTHORIZATION_FILE =
      selected.authorizationPath;

    validatorEnv
      .CRYLONEXUS_VALIDATOR_SESSION_KEY_FILE =
      selected.signingKeyPath;
  }

  return Object.freeze({
    operator: null,
    validator: selected.selected ? selected : null,
    validatorEnv
  });
}

module.exports = {
  selectStartupSessions
};
