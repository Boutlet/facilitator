import { resolve } from 'node:path';

import {
  archiveBOUTReference,
  currentImplementation,
  defaultBOUTReferenceTargets,
  validateBOUTImplementation,
} from './lib/bout-upgrade-validation.js';

// Offline: no network connection, deployments, or transactions.
const targets = {
  token: process.env.BOUT_REFERENCE_TOKEN_CONTRACT ?? defaultBOUTReferenceTargets.token,
  gateway:
    process.env.BOUT_REFERENCE_GATEWAY_CONTRACT ?? defaultBOUTReferenceTargets.gateway,
};
for (const fullyQualifiedName of Object.values(targets)) {
  const implementation = await currentImplementation(fullyQualifiedName);
  console.info(await validateBOUTImplementation(implementation));
}

if (process.env.BOUT_REFERENCE_BUILD_INFO_DIR) {
  const destination = resolve(process.env.BOUT_REFERENCE_BUILD_INFO_DIR);
  await archiveBOUTReference(destination, targets);
  console.info(`Immutable BOUT release reference archived: ${destination}`);
}
