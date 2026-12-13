import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type { Part } from '@google/genai';

const MODEL_NAME = 'gemini-4-hydrogen';
const MAX_PRODUCT_IMAGES = 4;
const MAX_REFERENCE_EXAMPLES = 18;
const MAX_REMOTE_IMAGE_BYTES = 4 * 1024 * 1024;

export interface ProductInput {
  name?: string;
  category?: string;
  family?: string;
  dimensions?: string;
  isCustomizable?: boolean;
  currentDescription?: string;
  imageUrls?: string[];
  extraHint?: string;
}

export interface ReferenceProductInput {
  name?: string;
  category?: string;
  family?: string;
  dimensions?: string;
  isCustomizable?: boolean;
  description?: string;
}

export interface DescribeProductBody {
  product?: ProductInput;
  referenceProducts?: ReferenceProductInput[];
}

export interface DescribeProductResult {
  status: number;
  body: Record<string, unknown>;
}

function getAiClient(apiKey: string | undefined): GoogleGenAI | null {
  const trimmed = apiKey?.trim();
  if (!trimmed) return null;
  return new GoogleGenAI({
    apiKey: trimmed,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

function normalizeImageMimeType(raw: string): string | null {
  const clean = raw.split(';')[0].trim().toLowerCase();
  if (clean === 'image/jpg') return 'image/jpeg';
  return SUPPORTED_IMAGE_MIME_TYPES.has(clean) ? clean : null;
}

function parseDataUrl(url: string): Part | null {
  const match = url.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) return null;
  const mimeType = normalizeImageMimeType(match[1]);
  if (!mimeType) return null;
  const data = match[2].replace(/\s+/g, '');
  if (!data) return null;
  return {
    inlineData: {
      mimeType,
      data,
    },
  };
}

async function fetchRemoteImageAsPart(url: string): Promise<Part | null> {
  if (!url.startsWith('https://')) return null;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(6000),
      headers: {
        Accept: 'image/*',
      },
    });
    if (!response.ok) return null;
    const rawContentType = response.headers.get('content-type') || '';
    const mimeType = normalizeImageMimeType(rawContentType);
    if (!mimeType) return null;

    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > MAX_REMOTE_IMAGE_BYTES) {
      return null;
    }

    return {
      inlineData: {
        mimeType,
        data: Buffer.from(arrayBuffer).toString('base64'),
      },
    };
  } catch {
    return null;
  }
}

async function buildImageParts(imageUrls: string[]): Promise<Part[]> {
  const candidates = imageUrls
    .map((u) => (typeof u === 'string' ? u.trim() : ''))
    .filter((u) => u.length > 0 && !u.startsWith('blob:') && !u.startsWith('file:'))
    .slice(0, MAX_PRODUCT_IMAGES);

  const resolved = await Promise.all(
    candidates.map(async (url) => {
      if (url.startsWith('data:image/')) {
        return parseDataUrl(url);
      }
      if (url.startsWith('https://')) {
        return fetchRemoteImageAsPart(url);
      }
      return null;
    })
  );

  return resolved.filter((part): part is Part => part !== null);
}

function selectReferenceExamples(
  referenceProducts: ReferenceProductInput[],
  targetCategory: string,
  targetFamily: string
): ReferenceProductInput[] {
  const catNorm = targetCategory.trim().toLowerCase();
  const famNorm = targetFamily.trim().toLowerCase();

  const valid = referenceProducts.filter(
    (item) => typeof item.description === 'string' && item.description.trim().length > 10
  );

  const scored = valid.map((item, idx) => {
    const itemCat = (item.category || '').trim().toLowerCase();
    const itemFam = (item.family || '').trim().toLowerCase();
    let score = 0;
    if (catNorm && itemCat === catNorm) score += 2;
    if (famNorm && itemFam === famNorm) score += 2;
    return { item, score, idx };
  });

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored.slice(0, MAX_REFERENCE_EXAMPLES).map((entry) => entry.item);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractErrorInfo(err: unknown): { status: number; message: string } {
  const rawMessage = err instanceof Error ? err.message : String(err || 'Error desconocido');
  const statusCandidate =
    typeof err === 'object' && err !== null && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : NaN;

  const upper = rawMessage.toUpperCase();
  if (upper.includes('HTTP_REFERRER_BLOCKED') || upper.includes('REFERER')) {
    return {
      status: 403,
      message:
        'La clave de API tiene restricciones de dominio web (HTTP referrer) activadas. En Google Cloud / AI Studio quita la restricción de sitios web de la clave porque Netlify la usa desde el servidor.',
    };
  }
  if (
    statusCandidate === 403 ||
    upper.includes('API_KEY_INVALID') ||
    upper.includes('API KEY NOT VALID') ||
    upper.includes('PERMISSION_DENIED')
  ) {
    return {
      status: statusCandidate === 400 ? 400 : 403,
      message: `La clave GEMINI_API_KEY no es válida o no tiene permisos (${rawMessage.slice(0, 180)}). Verifica en Netlify que copiaste la clave completa sin espacios y pulsaste "Trigger deploy".`,
    };
  }
  if (statusCandidate === 429 || upper.includes('RESOURCE_EXHAUSTED') || upper.includes('QUOTA')) {
    return {
      status: 429,
      message:
        'Se ha alcanzado el límite temporal de uso de la IA. Espera unos segundos o revisa tu cuota.',
    };
  }
  if (statusCandidate === 404 || upper.includes('NOT_FOUND')) {
    return {
      status: 502,
      message: `El servicio de análisis no encontró el modelo solicitado (${rawMessage.slice(0, 180)}).`,
    };
  }
  return {
    status: statusCandidate >= 400 && statusCandidate < 600 ? statusCandidate : 500,
    message: `Error al generar la descripción: ${rawMessage.slice(0, 220)}`,
  };
}

async function generateWithRetry(
  ai: GoogleGenAI,
  parts: Part[],
  systemInstruction: string
): Promise<string> {
  const maxAttempts = 3;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: MODEL_NAME,
        contents: { parts },
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      });
      const text = (response.text ?? '').trim();
      if (!text) {
        throw new Error('La respuesta recibida estaba vacía.');
      }
      return text;
    } catch (err: unknown) {
      lastError = err;
      const statusCandidate =
        typeof err === 'object' && err !== null && 'status' in err
          ? Number((err as { status?: unknown }).status)
          : NaN;
      const isTransient = statusCandidate === 503 || statusCandidate === 500;
      if (!isTransient || attempt === maxAttempts) {
        throw err;
      }
      await sleep(500 * attempt);
    }
  }

  throw lastError;
}

export async function handleDescribeProduct(
  body: DescribeProductBody,
  apiKey: string | undefined
): Promise<DescribeProductResult> {
  const ai = getAiClient(apiKey);
  if (!ai) {
    return {
      status: 500,
      body: {
        error:
          'La clave de IA (GEMINI_API_KEY) no está configurada en el servidor. Añádela en Settings > Secrets o en Environment variables de Netlify.',
      },
    };
  }

  const product = body?.product;
  if (!product) {
    return {
      status: 400,
      body: { error: 'Faltan los datos del producto a analizar.' },
    };
  }

  const imageUrls = Array.isArray(product.imageUrls) ? product.imageUrls : [];
  const imageParts = await buildImageParts(imageUrls);

  const hasName = typeof product.name === 'string' && product.name.trim().length > 0;
  const hasHint = typeof product.extraHint === 'string' && product.extraHint.trim().length > 0;

  if (imageParts.length === 0 && !hasName && !hasHint) {
    return {
      status: 400,
      body: {
        error:
          'Sube o enlaza al menos una fotografía del producto (o indica su nombre/notas) para poder sugerir una descripción.',
      },
    };
  }

  if (imageUrls.length > 0 && imageParts.length === 0) {
    return {
      status: 400,
      body: {
        error:
          'No se pudo leer ninguna de las fotografías proporcionadas. Asegúrate de subir la imagen con "Subir Archivo" o usar una URL https:// pública válida.',
      },
    };
  }

  const category = (product.category || '').trim();
  const family = (product.family || '').trim();
  const name = (product.name || '').trim();
  const dimensions = (product.dimensions || '').trim();
  const extraHint = (product.extraHint || '').trim();
  const currentDescription = (product.currentDescription || '').trim();
  const isCustomizable = Boolean(product.isCustomizable);

  const referenceProducts = Array.isArray(body.referenceProducts) ? body.referenceProducts : [];
  const selectedExamples = selectReferenceExamples(referenceProducts, category, family);

  const examplesBlock =
    selectedExamples.length > 0
      ? selectedExamples
          .map((ex, index) => {
            const meta = [
              ex.name ? `Nombre: ${ex.name.trim()}` : '',
              ex.category ? `Categoría: ${ex.category.trim()}` : '',
              ex.family ? `Familia: ${ex.family.trim()}` : '',
            ]
              .filter(Boolean)
              .join(' | ');
            const cleanDesc = (ex.description || '').trim().slice(0, 480);
            return `Ejemplo ${index + 1}${meta ? ` (${meta})` : ''}:\n${cleanDesc}`;
          })
          .join('\n\n')
      : 'No hay descripciones previas en el catálogo; redacta con un tono artesanal cercano, claro y elegante en español de España.';

  const systemInstruction = [
    'Eres el redactor artesanal de TR-KUMIKO, un taller español especializado en carpintería japonesa Kumiko, mandalas multicapa y piezas decorativas o utilitarias en madera (especialmente madera de tilo y maderas naturales).',
    'Tu trabajo es analizar con precisión las fotografías adjuntas del nuevo producto y aprender el estilo, vocabulario, estructura y ritmo de las descripciones anteriores del propio taller.',
    'Reglas estrictas:',
    '1. Devuelve ÚNICAMENTE el texto final de la descripción en español de España, listo para mostrar en la ficha del producto y editable por el artesano. Sin saludos, sin comillas, sin Markdown (ni asteriscos, ni guiones de lista, ni encabezados) y sin emojis.',
    '2. Describe fielmente lo que se aprecia en las fotografías (motivos, formas geométricas o florales, relieve multicapa, calados, tipo de objeto como mandala, lámpara, posavasos, cuadro, marco o detalle decorativo, textura y acabado natural). NO inventes materiales, números de capas ni detalles que no se vean claramente en las fotos o no aparezcan en los datos/notas del producto.',
    '3. Imita la estructura habitual del taller: empieza con 1 frase clara y cálida que presente qué representa la pieza y su carácter artesanal; añade 1 o 2 frases cortas útiles si proceden según las fotos (por ejemplo, si está formada por varias capas de madera visibles, si es un juego o accesorio para compartir, o si se puede colgar o apoyar en cualquier rincón).',
    isCustomizable
      ? '4. Como el producto admite personalización, incluye al final una frase breve acorde al estilo del taller indicando que los colores o acabados son personalizables (por ejemplo: "Los colores son totalmente personalizables.").'
      : '4. Este producto NO está marcado como personalizable, así que NO menciones que los colores sean personalizables.',
    '5. MUY IMPORTANTE sobre medidas: la ficha del producto ya tiene un campo separado de "Medidas aprox." que se muestra automáticamente debajo en la web. Por tanto, NO incluyas ni inventes medidas en la descripción (aunque algunos ejemplos antiguos las incluyan), salvo que el artesano lo pida expresamente en sus notas.',
    '6. Extensión recomendada: entre 2 y 5 líneas cortas, en párrafos breves separados por saltos de línea simples.',
  ].join('\n');

  const promptLines = [
    '=== DESCRIPCIONES ANTERIORES DEL TALLER (REFERENCIA DE ESTILO) ===',
    examplesBlock,
    '',
    '=== PRODUCTO A DESCRIBIR ===',
    `Nombre provisional: ${name || '(sin nombre todavía)'}`,
    `Categoría: ${category || 'General'}`,
    `Familia: ${family || 'General'}`,
    `Medidas aprox. (ya se muestran aparte en la web): ${dimensions || 'no especificadas'}`,
    `Admite personalización: ${isCustomizable ? 'Sí' : 'No'}`,
    `Fotografías adjuntas para analizar: ${imageParts.length}`,
  ];

  if (extraHint) {
    promptLines.push(`Notas adicionales del artesano: ${extraHint}`);
  }
  if (currentDescription) {
    promptLines.push(
      `Borrador o descripción actual (mejórala o propón una alternativa coherente manteniendo lo que corresponda):\n${currentDescription}`
    );
  }

  promptLines.push(
    '',
    'Analiza las imágenes adjuntas y redacta ahora la descripción sugerida siguiendo exactamente el estilo del taller:'
  );

  const requestParts: Part[] = [...imageParts, { text: promptLines.join('\n') }];

  try {
    const description = await generateWithRetry(ai, requestParts, systemInstruction);
    return {
      status: 200,
      body: {
        description,
        analyzedImagesCount: imageParts.length,
        examplesUsedCount: selectedExamples.length,
      },
    };
  } catch (err: unknown) {
    const { status, message } = extractErrorInfo(err);
    return {
      status,
      body: { error: message },
    };
  }
}
