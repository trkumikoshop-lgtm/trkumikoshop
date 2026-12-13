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

  const result = await handleDescribeProduct(body, process.env.GEMINI_API_KEY);
  return Response.json(result.body, { status: result.status });
};
