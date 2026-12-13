declare module "*.wasm" {
  const assetPath: string;
  export default assetPath;
}

declare const __PASEO_PREBUNDLED__: boolean | undefined;
declare module "*paseo-client.mjs" {
  export const createHostClient: typeof import("@getpaseo/client/node").createHostClient;
}
