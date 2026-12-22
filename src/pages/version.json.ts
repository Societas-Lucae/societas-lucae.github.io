import type { APIRoute } from 'astro';

/** Commit of the deployed site: the CMS reads it to announce that a publication is online. */
export const GET: APIRoute = () => new Response(JSON.stringify({ commit: process.env.COMMIT_REF ?? null }));
