import * as s from "remix/data-schema";
import * as f from "remix/data-schema/form-data";

export const LoginSchema = f.object({
  handle: f.field(s.string()),
  returnTo: f.field(s.optional(s.string())),
});
