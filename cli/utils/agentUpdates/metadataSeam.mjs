// Publication runs only after a proven launch and its durable baseline.
export function syncMetadata() {
    return { status: 'unsynced', reason: 'metadata_publication_pending' };
}
