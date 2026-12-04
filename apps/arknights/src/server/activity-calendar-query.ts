import { createServerFn } from "@tanstack/react-start";

export const getOfficialCalendar = createServerFn({ method: "GET" }).handler(async () => {
  const { readActivityCalendar } = await import("./activity-calendar");
  return readActivityCalendar();
});
