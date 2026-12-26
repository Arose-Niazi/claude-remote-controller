import type { Socket } from 'socket.io-client';

/** Emit `event` and resolve with the `resultEvent` that carries the same requestId. */
export function request<T extends { requestId?: string }>(
  socket: Socket,
  event: string,
  resultEvent: string,
  payload: object,
  timeoutMs: number
): Promise<T> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const finish = () => {
      clearTimeout(timer);
      socket.off(resultEvent, onResult);
    };
    const onResult = (result: T) => {
      if (result.requestId !== requestId) return;
      finish();
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish();
      reject(new Error('The machine did not answer. Check that it is awake and online.'));
    }, timeoutMs);
    socket.on(resultEvent, onResult);
    socket.emit(event, { ...payload, requestId });
  });
}
