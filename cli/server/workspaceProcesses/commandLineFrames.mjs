// The wire format between the reader and the child process that reads command lines.
//
// Requests (reader to child): one text line per batch, `<batchId> <pid>:<mode>[:<cap>] ...`. Mode `d` asks for a digest only (32 bytes
// whatever the size of the line), mode `b` for the bytes, refused (`big`) when the line is longer than `cap`.
// Frames (child to reader): `[type u8][payload length u32 LE][payload]`.
//   type 1, a mark, sent before each file is read so that a stall names its culprit, and once more when the last file is read and the
//   answer follows (index equal to the number of requests): batch id u32, index u32.
//   type 2, an answer to a whole batch: batch id u32, length of the JSON u32, the JSON (one result per request, in order), then the
//   bytes of the command lines, one after the other (each result tells its offset and length). The bytes of one answer never pass
//   ANSWER_CAP: a request that would pass it is answered `later` and asked again in the next batch.

export const FRAME_MARK = 1;
export const FRAME_ANSWER = 2;
export const ANSWER_CAP = 1024 * 1024;
const HEADER = 5;
const MAX_FRAME = ANSWER_CAP + 512 * 1024;

const markBuffer = Buffer.allocUnsafe(13);
markBuffer[0] = FRAME_MARK;
markBuffer.writeUInt32LE(8, 1);

export function encodeMark(batchId, index) {
    markBuffer.writeUInt32LE(batchId, HEADER);
    markBuffer.writeUInt32LE(index, HEADER + 4);
    return markBuffer;
}

export function encodeAnswer(batchId, results, data, dataLength) {
    const json = Buffer.from(JSON.stringify(results));
    const frame = Buffer.allocUnsafe(HEADER + 8 + json.length + dataLength);
    frame[0] = FRAME_ANSWER;
    frame.writeUInt32LE(8 + json.length + dataLength, 1);
    frame.writeUInt32LE(batchId, HEADER);
    frame.writeUInt32LE(json.length, HEADER + 4);
    json.copy(frame, HEADER + 8);
    if (dataLength) data.copy(frame, HEADER + 8 + json.length, 0, dataLength);
    return frame;
}

function decode(type, payload, onFrame) {
    if (type === FRAME_MARK) {
        onFrame({ type, batchId: payload.readUInt32LE(0), index: payload.readUInt32LE(4) });
    } else if (type === FRAME_ANSWER) {
        const jsonLength = payload.readUInt32LE(4);
        onFrame({
            type,
            batchId: payload.readUInt32LE(0),
            results: JSON.parse(payload.toString('utf8', 8, 8 + jsonLength)),
            data: payload.subarray(8 + jsonLength),
        });
    }
}

// Collects the chunks of a pipe and hands out whole frames. The payload of a frame is allocated once, at the size its header gives,
// and every byte is copied into it once: a frame that arrives in many chunks costs the same as one that arrives in one.
export function createFrameParser(onFrame) {
    const header = Buffer.allocUnsafe(HEADER);
    const markPayload = Buffer.allocUnsafe(8);
    let have = 0;
    let type = 0;
    let payload = null;
    let filled = 0;
    return {
        push(chunk) {
            let offset = 0;
            while (offset < chunk.length) {
                if (!payload) {
                    const take = Math.min(HEADER - have, chunk.length - offset);
                    chunk.copy(header, have, offset, offset + take);
                    have += take;
                    offset += take;
                    if (have < HEADER) break;
                    have = 0;
                    type = header[0];
                    const length = header.readUInt32LE(1);
                    if (length > MAX_FRAME) throw new Error('frame too long');
                    payload = type === FRAME_MARK && length === 8 ? markPayload : Buffer.allocUnsafe(length);
                    filled = 0;
                    if (length === 0) { decode(type, payload, onFrame); payload = null; }
                    continue;
                }
                const take = Math.min(payload.length - filled, chunk.length - offset);
                chunk.copy(payload, filled, offset, offset + take);
                filled += take;
                offset += take;
                if (filled === payload.length) {
                    const whole = payload;
                    payload = null;
                    decode(type, whole, onFrame);
                }
            }
        },
    };
}
