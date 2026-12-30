import { expectedWorkstationHeader } from "../memory-client.js";

export function paAccess(bootstrap, workstation) {
  const pa = bootstrap?.personalAgent;
  const hasIdentity = Boolean(bootstrap?.workstationUuid);
  const enabled = hasIdentity && pa?.enabled === true;
  const migrationBlocked = hasIdentity && Array.isArray(pa?.blocked) && pa.blocked.length > 0;
  const localRecovery = hasIdentity && !workstation.instanceId && pa?.recoveryOnly === true;
  return {
    canOpen: enabled || migrationBlocked || localRecovery,
    organizeProjectIds: enabled && Array.isArray(pa.organizeProjectIds) ? pa.organizeProjectIds : [],
  };
}

export function createPaApi(api, workstationUuid) {
  return (path, options) => {
    const headers = new Headers(options?.headers);
    headers.set(expectedWorkstationHeader, workstationUuid);
    return api(path, { ...options, headers });
  };
}
