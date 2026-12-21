/**
 * Shared WebSocket connection status so the shell can surface reconnect state.
 * The transport owns transitions; UI only reads the reactive object.
 */
export type ConnectionStatus = "connecting" | "online" | "reconnecting";

export interface ConnectionState {
  status: ConnectionStatus;
  /** Failed reconnect attempts since the last successful connection. */
  attempt: number;
  /** Delay before the next automatic attempt (ms); 0 when online. */
  nextRetryMs: number;
}

export const connection = $state<ConnectionState>({
  status: "connecting",
  attempt: 0,
  nextRetryMs: 0,
});

export function setConnectionStatus(status: ConnectionStatus, attempt = 0, nextRetryMs = 0): void {
  connection.status = status;
  connection.attempt = attempt;
  connection.nextRetryMs = nextRetryMs;
}

export function resetConnectionState(): void {
  setConnectionStatus("connecting");
}
