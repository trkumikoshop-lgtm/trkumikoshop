import { handleDescribeProduct } from '../../server/describeProduct.ts';
import type { DescribeProductBody } from '../../server/describeProduct.ts';

export default async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') {
    return Response.json({ error: 'Método no permitido.' }, { status: 405 });
  }

  let body: DescribeProductBody;
  try {
    body = (await req.json()) as DescribeProductBody;
  } catch {
    return Response.json({ error: 'Cuerpo JSON inválido.' }, { status: 400 });
  }

  const netlifyEnv = (
    globalThis as { Netlify?: { env?: { get?: (name: string) => string | undefined } } }
  ).Netlify?.env;
  const apiKey = netlifyEnv?.get?.('GEMINI_API_KEY') ?? process.env.GEMINI_API_KEY;

  const result = await handleDescribeProduct(body, apiKey);
  return Response.json(result.body, { status: result.status });
};
