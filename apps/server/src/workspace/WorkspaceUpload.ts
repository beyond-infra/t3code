import {
  ProjectCreateWorkspaceUploadInput,
  ProjectWriteFileError,
  WORKSPACE_UPLOAD_MAX_BYTES,
  WORKSPACE_UPLOAD_ROUTE_PREFIX,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { AssetSigner } from "../assets/AssetSigner.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import { requestUrl } from "../requestUrl.ts";
import { WorkspaceFileSystem } from "./WorkspaceFileSystem.ts";

const UploadClaims = Schema.fromJsonString(
  Schema.Struct({
    kind: Schema.Literal("workspace-upload"),
    input: ProjectCreateWorkspaceUploadInput,
    expiresAt: Schema.Number,
  }),
);
const encodeClaims = Schema.encodeSync(UploadClaims);
const decodeClaims = Schema.decodeUnknownOption(UploadClaims);

export const issueWorkspaceUploadUrl = Effect.fn("WorkspaceUpload.issue")(function* (
  input: ProjectCreateWorkspaceUploadInput,
) {
  if (input.file.size > WORKSPACE_UPLOAD_MAX_BYTES) {
    return yield* new ProjectWriteFileError({
      cwd: input.cwd,
      relativePath: input.relativePath,
      failure: "operation_failed",
      cause: new Error("Uploads are limited to 50 MB per file."),
    });
  }
  const workspace = yield* WorkspaceFileSystem;
  const signer = yield* AssetSigner;
  const expiresAt = (yield* Clock.currentTimeMillis) + 5 * 60_000;
  const payload = base64UrlEncode(encodeClaims({ kind: "workspace-upload", input, expiresAt }));
  return yield* workspace.resolveUploadTarget(input).pipe(
    Effect.andThen(signer.sign(payload)),
    Effect.map((signature) => ({
      relativeUrl: `${WORKSPACE_UPLOAD_ROUTE_PREFIX}/${payload}.${signature}`,
    })),
    Effect.mapError(
      (cause) =>
        new ProjectWriteFileError({
          cwd: input.cwd,
          relativePath: input.relativePath,
          failure: "operation_failed",
          cause,
        }),
    ),
  );
});

const validateToken = Effect.fn("WorkspaceUpload.validate")(function* (token: string) {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const signer = yield* AssetSigner;
  const verified = yield* signer.verify(payload, signature).pipe(Effect.orElseSucceed(() => false));
  if (!verified) return null;
  const claims = Option.getOrNull(decodeClaims(base64UrlDecodeUtf8(payload)));
  const now = yield* Clock.currentTimeMillis;
  return claims && claims.expiresAt > now && claims.input.file.size <= WORKSPACE_UPLOAD_MAX_BYTES
    ? claims.input
    : null;
});

export const routeLayer = HttpRouter.add(
  "POST",
  `${WORKSPACE_UPLOAD_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) return HttpServerResponse.empty({ status: 400 });
    const input = yield* validateToken(
      url.value.pathname.slice(WORKSPACE_UPLOAD_ROUTE_PREFIX.length + 1),
    );
    if (!input) return HttpServerResponse.empty({ status: 404 });
    const length = request.headers["content-length"];
    if (length !== undefined && Number(length) !== input.file.size) {
      return HttpServerResponse.text("The upload size has changed.", { status: 400 });
    }
    const workspace = yield* WorkspaceFileSystem;
    return yield* workspace.receiveUpload(input, Stream.toAsyncIterable(request.stream)).pipe(
      Effect.as(HttpServerResponse.empty({ status: 204 })),
      Effect.tapError((cause) => Effect.logWarning("Workspace upload failed.", { cause })),
      Effect.orElseSucceed(() =>
        HttpServerResponse.text("The file could not be saved.", { status: 409 }),
      ),
    );
  }),
  { redactedParams: ["*"] },
);
