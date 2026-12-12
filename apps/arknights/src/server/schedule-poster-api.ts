import { POSTER_MAX_BYTES, readPosterFile, SchedulePosterClientError, type SchedulePosterDocument } from "@/schedule-poster-document";
import { loadPosterSnapshot as defaultLoadPosterSnapshot, savePosterSnapshot as defaultSavePosterSnapshot } from "@/server/schedule-poster-store";

const headers = { "Cache-Control": "no-store" };

export type PosterApiStore = {
  loadPosterSnapshot: (code: string) => Promise<SchedulePosterDocument>;
  savePosterSnapshot: (doc: SchedulePosterDocument) => Promise<string>;
};

export function createSchedulePosterHandlers(store: PosterApiStore = {
  loadPosterSnapshot: defaultLoadPosterSnapshot,
  savePosterSnapshot: defaultSavePosterSnapshot,
}) {
  async function getSchedulePoster(request: Request): Promise<Response> {
    try {
      const doc = await store.loadPosterSnapshot(new URL(request.url).searchParams.get("code") ?? "");
      return Response.json({ document: doc }, { headers });
    } catch {
      return Response.json({ error: "未找到作业。请确认作业码和网站地址；本地作业码只在生成它的服务中有效。" }, { status: 404, headers });
    }
  }

  async function createSchedulePoster(request: Request): Promise<Response> {
    try {
      const origin = request.headers.get("origin");
      if (origin) {
        let originHost: string;
        try {
          originHost = new URL(origin).host;
        } catch {
          return Response.json({ error: "请在本站生成作业码。" }, { status: 403, headers });
        }
        if (originHost !== (request.headers.get("host") ?? new URL(request.url).host)) {
          return Response.json({ error: "请在本站生成作业码。" }, { status: 403, headers });
        }
      }
      let size = 0;
      const chunks: Uint8Array[] = [];
      const reader = request.body?.getReader();
      if (!reader) throw new SchedulePosterClientError("缺少作业内容。", 400);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > POSTER_MAX_BYTES) {
          await reader.cancel();
          return Response.json({ error: "作业文件不能超过 256 KB。" }, { status: 413, headers });
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      const code = await store.savePosterSnapshot(readPosterFile(new TextDecoder().decode(bytes)));
      return Response.json({ code }, { status: 201, headers });
    } catch (error) {
      if (error instanceof SchedulePosterClientError) {
        return Response.json({ error: error.message }, { status: error.status, headers });
      }
      return Response.json({ error: "保存失败，请稍后重试。" }, { status: 500, headers });
    }
  }

  return { getSchedulePoster, createSchedulePoster };
}

const defaultHandlers = createSchedulePosterHandlers();

export const getSchedulePoster = defaultHandlers.getSchedulePoster;
export const createSchedulePoster = defaultHandlers.createSchedulePoster;
