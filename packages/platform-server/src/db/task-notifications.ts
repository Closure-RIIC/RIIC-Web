import type { Notification, PoolClient } from "pg";

export const PLAN_TASK_NOTIFY_CHANNEL = "plan_task_available";
export const AGENT_CANCELLATION_NOTIFY_CHANNEL = "agent_schedule_cancellation";

export type TaskListenerDependencies = {
  connect: () => Promise<PoolClient>;
  reconnectDelayMs: number;
};

export async function listenForTaskAvailability(
  queue: "plan" | "agentCancellation",
  onNotify: () => void,
  dependencies: TaskListenerDependencies,
): Promise<() => Promise<void>> {
  const channel = queue === "plan" ? PLAN_TASK_NOTIFY_CHANNEL : AGENT_CANCELLATION_NOTIFY_CHANNEL;
  type ActiveListener = {
    client: PoolClient;
    notification: (message: Notification) => void;
    error: (error: Error) => void;
    end: () => void;
    released: boolean;
  };

  let stopped = false;
  let active: ActiveListener | null = null;
  let connecting: Promise<void> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, Math.max(0, dependencies.reconnectDelayMs));
    reconnectTimer.unref();
  };

  const release = (listener: ActiveListener, error?: Error) => {
    if (listener.released) return;
    listener.released = true;
    listener.client.off("notification", listener.notification);
    listener.client.off("error", listener.error);
    listener.client.off("end", listener.end);
    if (active === listener) active = null;
    try {
      listener.client.release(error);
    } catch {
      // The pool may already have discarded a broken client.
    }
  };

  const connectionFailed = (listener: ActiveListener, error: Error) => {
    if (listener.released) return;
    console.error(JSON.stringify({ event: "task_listener_disconnected", queue }));
    release(listener, error);
    scheduleReconnect();
  };

  const connect = async () => {
    if (stopped || connecting || active) return;
    const task = (async () => {
      let listener: ActiveListener | null = null;
      try {
        const client = await dependencies.connect();
        if (stopped) {
          client.release();
          return;
        }
        listener = {
          client,
          notification: (message) => {
            if (!stopped && message.channel === channel) onNotify();
          },
          error: (error) => {
            if (listener) connectionFailed(listener, error);
          },
          end: () => {
            if (listener) connectionFailed(listener, new Error("PostgreSQL LISTEN connection ended."));
          },
          released: false,
        };
        active = listener;
        client.on("notification", listener.notification);
        client.on("error", listener.error);
        client.on("end", listener.end);
        await client.query(`LISTEN ${channel}`);
      } catch (error) {
        if (listener) release(listener, error instanceof Error ? error : new Error(String(error)));
        console.error(JSON.stringify({ event: "task_listener_unavailable", queue }));
        scheduleReconnect();
      }
    })();
    connecting = task;
    try {
      await task;
    } finally {
      if (connecting === task) connecting = null;
      if (!stopped && !active && !reconnectTimer) scheduleReconnect();
    }
  };

  await connect();
  return async () => {
    stopped = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    await connecting?.catch(() => undefined);
    const listener = active;
    if (!listener) return;
    try {
      await listener.client.query(`UNLISTEN ${channel}`);
      release(listener);
    } catch (error) {
      // Never return a connection still subscribed to a worker channel to the pool.
      release(listener, error instanceof Error ? error : new Error("UNLISTEN failed"));
    }
  };
}
