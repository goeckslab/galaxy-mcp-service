import type { components, GalaxyApiPaths } from "@galaxyproject/galaxy-api-client";

type Method = "get" | "post" | "put";
type Json<R> = R extends { content: { "application/json": infer T } } ? T : never;
/** What Galaxy's API description says a successful request answers. */
type Answer<P extends keyof GalaxyApiPaths, M extends Method> = M extends keyof DefaultViews<P>
  ? DefaultViews<P>[M]
  : GalaxyApiPaths[P][M] extends { responses: infer R }
    ? Json<R[keyof R & (200 | 201)]>
    : never;
/**
 * The description also lists the views a request can ask for; the service asks for none. It leaves
 * a dataset's answer undescribed.
 */
type DefaultViews<P> = P extends "/api/histories"
  ? { get: components["schemas"]["HistorySummary"][] }
  : P extends "/api/datasets/{dataset_id}"
    ? { get: components["schemas"]["HDADetailed"] }
    : unknown;

type Named<T> = { [K in keyof T as string extends K ? never : K]: T[K] };
/** `T` with any field left out. An object described without field names may hold anything. */
type Partly<T> = T extends readonly (infer U)[]
  ? Partly<U>[]
  : T extends object
    ? [keyof Named<T>] extends [never]
      ? T
      : { [K in keyof Named<T>]?: Partly<T[K]> | undefined }
    : T;

/**
 * A fake Galaxy's successful answer. A field or value the endpoint does not have is a type error,
 * so a test cannot pass on something the real Galaxy never sends; fields may be left out. Write
 * the answer in the call, or give its variable the type `GalaxyAnswer`: TypeScript lets extra
 * fields through from an untyped variable.
 */
export const galaxyReply = <P extends keyof GalaxyApiPaths, M extends Method = "get">(
  _path: P,
  body: GalaxyAnswer<P, M>,
  _method?: M,
) => Response.json(body);
export type GalaxyAnswer<P extends keyof GalaxyApiPaths, M extends Method = "get"> = Partly<
  Answer<P, M>
>;

/** An answer Galaxy's description does not cover: an OAuth server, or an undescribed endpoint. */
export const otherReply = (body: unknown) => Response.json(body);
