import { defineHandler } from "nitro";
import { mobileMirror } from "./mirror.ts";

export default defineHandler(event => mobileMirror.download(event.req));
