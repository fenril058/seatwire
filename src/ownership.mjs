import { observeProcess } from './identity.mjs';

// Ownership decisions need positive evidence; an unobservable process must not release a name.
export function requireObservedOwnership(record) {
  const observation=observeProcess(record);
  if(observation.state==='unknown') throw Error(`cannot verify existing name ownership (${observation.reason}); registration and managed records retained`);
  return observation.state==='present';
}
