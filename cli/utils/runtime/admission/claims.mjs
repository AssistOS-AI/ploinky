import path from 'node:path';
import { newId, sameProcess } from './state.mjs';

// One durable process record can hold several concurrent callbacks (including
// nested source preparation). Each callback releases only its own receipt.
export function addClaim(state, actor, reservationId, options) {
    state.ensureClaims();
    if (!actor.start || actor.start.length > 192 || /[/\0]/u.test(actor.start)) {
        throw state.invalid('Invalid process start identity for a mutation claim');
    }
    const target = path.join(state.claimsDir, `${actor.pid}-${actor.start}.json`);
    const current = state.read(target);
    if (current && (!sameProcess(current, actor) || !Array.isArray(current.receipts))) {
        throw state.invalid('The mutation claim path belongs to another process');
    }
    const receipt = {
        id: newId(), operation: options.operation || 'workspace-mutation', reservationId,
        requireQuiescenceOnOwnerDeath: options.requireQuiescenceOnOwnerDeath === true,
    };
    writeClaims(state, target, actor, [...(current?.receipts || []), receipt]);
    return { target, id: receipt.id };
}

function writeClaims(state, target, actor, receipts) {
    state.write(target, {
        ...actor, operation: receipts[0].operation, receipts,
        requireQuiescenceOnOwnerDeath: receipts.some(receipt => receipt.requireQuiescenceOnOwnerDeath),
    });
}

export function releaseClaim(state, actor, { target, id }) {
    const current = state.read(target);
    if (!current || !sameProcess(current, actor) || !Array.isArray(current.receipts)) {
        throw state.invalid('Mutation claim ownership changed');
    }
    const remaining = current.receipts.filter(receipt => receipt.id !== id);
    if (remaining.length === current.receipts.length) throw state.invalid('Mutation claim receipt was replaced');
    if (remaining.length) writeClaims(state, target, actor, remaining);
    else state.remove(target);
}
