import Anthropic from "@anthropic-ai/sdk";

const MODELO = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";

// Sufijo de estilo fijo del canal (guía de producción). Se puede cambiar con ESTILO_IA en .env.local.
export const ESTILO_IA =
  process.env.ESTILO_IA ||
  "cinematic documentary still, muted desaturated cold tones with subtle sepia, soft volumetric light, fine film grain, photorealistic, 16:9, no text, no logos, no watermark";

// Narración en español a ritmo documental: ~2.5 palabras por segundo (~150 ppm).
// Es una estimación; la duración real se ajustará con tu audio en la Fase 2.
const PALABRAS_POR_SEGUNDO = 2.5;

const INSTRUCCIONES = `Eres el asistente de producción del canal de YouTube "Latitud Oscura" (historias reales de lugares oscuros o misteriosos, narradas en español).

Recibirás un guion. Divídelo en escenas visuales para el montaje.

Reglas:
- Usa SOLO el texto de narración. Ignora indicaciones de edición, notas, títulos de sección, marcas de tiempo y acotaciones (normalmente entre corchetes, paréntesis o etiquetadas como EDICIÓN / VISUAL / NOTA), pero úsalas como pista para elegir el recurso visual.
- Copia la narración de cada escena TEXTUALMENTE, sin resumir ni reescribir.
- Cada escena debe durar entre 5 y 15 segundos de narración (aprox. 12 a 38 palabras). Corta en pausas naturales.
- Para cada escena da 3 consultas de búsqueda EN INGLÉS, concretas y visuales. Ordénalas de más específica a más genérica.
  - En escenas "historica", la primera consulta debe ser MUY corta (1 o 2 palabras): el nombre propio del lugar, la persona o el objeto tal como aparecería en el título de un archivo de Wikimedia Commons (ej. "Fordlandia", "Henry Ford", "Tapajós River"). No añadas años ni verbos. La segunda puede combinar ese nombre con un sustantivo (ej. "Fordlandia houses").
  - La tercera consulta es siempre genérica (2 a 3 palabras), sin nombres propios, para bancos de video como Pixabay (ej. "jungle river aerial", "old steamship").
- "tipo" es "historica" si la escena describe personas, hechos o lugares concretos del pasado (mejor una foto de archivo real), o "ambiente" si basta con un plano genérico (selva, mar, ruinas, niebla, etc.).
- "personas_sensibles" es true si la escena trata de muerte, crimen, enfermedad, violencia o víctimas. En ese caso las consultas deben buscar lugares, objetos o paisajes, NUNCA personas.
- "nota_visual": una frase breve en español con la idea visual de la escena.
- "capitulo": si la escena ABRE una nueva sección del guion (por ejemplo, tras una marca como [ESCENA 3 — POR QUÉ LA AMAZONÍA]), un título de capítulo corto en español (2 a 5 palabras) basado en esa sección. La primera escena siempre lleva capitulo. Si la escena continúa la sección anterior, usa null.

Responde ÚNICAMENTE con JSON válido, sin texto adicional, con esta forma:
{"escenas":[{"narracion":"...","consultas":["...","...","..."],"tipo":"historica","personas_sensibles":false,"nota_visual":"...","capitulo":"El sueño de Ford"}]}`;

function cliente() {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error("Falta ANTHROPIC_API_KEY en .env.local");
  }
  return new Anthropic();
}

function textoDe(respuesta) {
  return respuesta.content
    .filter((bloque) => bloque.type === "text")
    .map((bloque) => bloque.text)
    .join("");
}

function extraerJSON(texto) {
  const inicio = texto.indexOf("{");
  const fin = texto.lastIndexOf("}");
  if (inicio === -1 || fin === -1) {
    throw new Error("La respuesta de IA no contiene JSON.");
  }
  return JSON.parse(texto.slice(inicio, fin + 1));
}


// La clave permanece exclusivamente en el servidor. AI_PROVIDER permite elegir
// proveedor explícitamente; si no se indica, OpenAI se usa cuando hay clave.
async function generarTexto(instrucciones, entrada, maxTokens) {
  const proveedor = (process.env.AI_PROVIDER || (process.env.OPENAI_API_KEY ? "openai" : "anthropic")).toLowerCase();
  if (proveedor === "anthropic") {
    const respuesta = await cliente().messages.create({
      model: MODELO, max_tokens: maxTokens, system: instrucciones,
      messages: [{ role: "user", content: entrada }],
    });
    return textoDe(respuesta);
  }
  if (proveedor !== "openai") throw new Error("AI_PROVIDER debe ser openai o anthropic.");
  if (!process.env.OPENAI_API_KEY) throw new Error("Falta OPENAI_API_KEY en .env.local.");
  let respuesta;
  try {
    respuesta = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
        instructions: instrucciones, input: entrada, max_output_tokens: maxTokens,
      }),
      signal: AbortSignal.timeout(120000),
    });
  } catch {
    throw new Error("No se pudo conectar con OpenAI. Comprueba tu conexión e inténtalo de nuevo.");
  }
  if (!respuesta.ok) {
    const estado = respuesta.status;
    if (estado === 401) throw new Error("OpenAI rechazó la clave. Revisa OPENAI_API_KEY.");
    if (estado === 429) {
      let codigo = "";
      try { codigo = (await respuesta.json())?.error?.code || ""; } catch {}
      if (codigo === "insufficient_quota") throw new Error("OpenAI indica que se agotó la cuota o el saldo del proyecto. Revisa la facturación y los límites de la organización.");
      if (codigo === "rate_limit_exceeded") throw new Error("OpenAI indica que se alcanzó un límite temporal de solicitudes o tokens para este modelo. Espera un minuto e inténtalo de nuevo; revisa los límites del proyecto si continúa.");
      throw new Error("OpenAI devolvió un límite 429, pero no identificó su causa. Revisa la cuota, los límites del proyecto y los límites del modelo.");
    }
    throw new Error(`OpenAI no pudo completar la solicitud (código ${estado}).`);
  }
  const datos = await respuesta.json();
  const texto = (datos.output || []).flatMap(item => item.content || [])
    .filter(item => item.type === "output_text").map(item => item.text || "").join("");
  if (!texto || datos.status === "incomplete") throw new Error("OpenAI devolvió una respuesta vacía o incompleta.");
  return texto;
}

function contarPalabras(texto) {
  return texto.trim().split(/\s+/).filter(Boolean).length;
}

export async function dividirEnEscenas(guion) {
  const texto = await generarTexto(INSTRUCCIONES, guion, 16000);
  const datos = extraerJSON(texto);
  if (!Array.isArray(datos.escenas) || datos.escenas.length === 0) {
    throw new Error("La IA no devolvió escenas.");
  }

  let inicio = 0;
  return datos.escenas.map((escena, i) => {
    const palabras = contarPalabras(escena.narracion || "");
    const duracion = Math.max(3, Math.round(palabras / PALABRAS_POR_SEGUNDO));
    const resultado = {
      id: `e${String(i + 1).padStart(3, "0")}`,
      numero: i + 1,
      narracion: escena.narracion || "",
      palabras,
      duracion_estimada: duracion,
      inicio_estimado: inicio,
      consultas: Array.isArray(escena.consultas) ? escena.consultas.slice(0, 3) : [],
      tipo: escena.tipo === "historica" ? "historica" : "ambiente",
      personas_sensibles: Boolean(escena.personas_sensibles),
      nota_visual: escena.nota_visual || "",
      capitulo: typeof escena.capitulo === "string" && escena.capitulo.trim() ? escena.capitulo.trim() : i === 0 ? "Introducción" : null,
      seleccion: null,
      necesita_ia: false,
    };
    inicio += duracion;
    return resultado;
  });
}

const INSTRUCCIONES_PROMPT = `Escribes prompts para generar imágenes fijas de un documental de YouTube (canal "Latitud Oscura": historias reales de lugares oscuros o misteriosos).

Reglas:
- Un solo prompt, en inglés, de 40 a 70 palabras, describiendo una escena concreta y visual: lugar, época, luz, encuadre.
- Nunca muestres caras reconocibles de personas reales ni recrees a personas reales identificables. Si hay personas, que aparezcan de espaldas, lejos o en silueta.
- Si la escena trata de muerte, violencia, crimen o víctimas, muestra el lugar o los objetos, nunca cuerpos, heridas ni sufrimiento.
- Sin texto, logos ni marcas de agua.
- No incluyas el estilo general (se añade aparte).
Responde solo con el prompt, sin comillas ni explicaciones.`;

export async function generarPromptIA({ titulo, narracion, nota_visual }) {
  const texto = await generarTexto(INSTRUCCIONES_PROMPT, `Video: ${titulo || "sin título"}\nNarración de la escena: ${narracion}\nIdea visual: ${nota_visual || "—"}`, 400);
  const base = texto.trim().replace(/^"|"$/g, "").replace(/[.\s]+$/, "");
  return `${base}, ${ESTILO_IA}`;
}
