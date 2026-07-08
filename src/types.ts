/**
 * Minimal identity passed through the pipeline. In the original system this came
 * from a JWT; here it is just an owner id used for row ownership (`created_by`)
 * and scoping list/detail queries. Any stable UUID works — see bin/research-cli.ts.
 */
export type PipelineUser = {
  userId: string;
  email: string;
};

/** Back-compat alias — the pipeline modules refer to this as AuthUser. */
export type AuthUser = PipelineUser;
