"use strict";

const fs = require("node:fs");
const path = require("node:path");
const ort = require("onnxruntime-node");

const WORD_GLOBAL_RE = /[a-záéíóúüñ]+/gi;
const WORD_LOCAL_RE = /[a-záéíóúüñ]+/i;

function normNfc(text) {
  return String(text ?? "")
    .normalize("NFC")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

function stripAccentsBasic(word) {
  const placeholder = "__enie__";
  const replaced = word.toLowerCase().replace(/ñ/g, placeholder);
  const stripped = replaced
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "");
  return stripped.replaceAll(placeholder, "ñ");
}

function extractTokens(text) {
  const matches = text.toLowerCase().match(WORD_GLOBAL_RE);
  return matches ? matches.map((t) => t.toLowerCase()) : [];
}

function verseEndingKey(verse, suffixLen = 3, stripAccents = true) {
  const matches = extractTokens(verse);
  if (matches.length === 0) return "";
  const lastRaw = matches[matches.length - 1];
  const last = stripAccents ? stripAccentsBasic(lastRaw) : lastRaw;
  return last.length >= suffixLen ? last.slice(-suffixLen) : last;
}

function buildTfidfVector(tokens, tfidfMeta) {
  const {
    vocab,
    idf,
    ngram_range: ngramRange,
    sublinear_tf: sublinearTf,
    norm,
  } = tfidfMeta;
  const vocabSize = tfidfMeta.vocab_size ?? idf.length;
  const minN = Array.isArray(ngramRange) ? ngramRange[0] : 1;
  const maxN = Array.isArray(ngramRange) ? ngramRange[1] : 1;

  const tfCounts = new Map();

  for (let i = 0; i < tokens.length; i++) {
    let gram = "";
    for (let n = 1; n <= maxN; n++) {
      const idx = i + n - 1;
      if (idx >= tokens.length) break;
      gram = n === 1 ? tokens[idx] : `${gram} ${tokens[idx]}`;
      if (n >= minN) {
        const termId = vocab[gram];
        if (termId !== undefined) {
          tfCounts.set(termId, (tfCounts.get(termId) ?? 0) + 1);
        }
      }
    }
  }

  const vec = new Float64Array(vocabSize);
  let normSq = 0;

  for (const [termId, count] of tfCounts.entries()) {
    const tf = sublinearTf ? 1 + Math.log(count) : count;
    const weight = tf * (idf[termId] ?? 1);
    vec[termId] = weight;
    if (norm === "l2") {
      normSq += weight * weight;
    }
  }

  if (norm === "l2" && normSq > 0) {
    const invNorm = 1 / Math.sqrt(normSq);
    for (let i = 0; i < vocabSize; i++) {
      vec[i] *= invNorm;
    }
  }

  return vec;
}

function projectSvd(tfidfVec, svdMeta) {
  const { n_components: nComp, components } = svdMeta;
  const out = new Float32Array(nComp);
  const vocabSize = tfidfVec.length;

  for (let c = 0; c < nComp; c++) {
    const row = components[c];
    let acc = 0;
    const limit = Math.min(vocabSize, row.length);
    for (let j = 0; j < limit; j++) {
      const v = tfidfVec[j];
      if (v !== 0) acc += v * row[j];
    }
    out[c] = acc;
  }

  return out;
}

function extractStructFeatures({ titulo = "", texto = "" }, preprocessMeta) {
  const normTitle = normNfc(titulo);
  const normText = normNfc(texto);

  const stanzas = normText.split(/\n\n+/).filter((s) => s.trim().length > 0);
  const verses = normText
    .split("\n")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);

  const tokens = extractTokens(normText);
  const titleTokens = new Set(
    extractTokens(normTitle).filter((t) => t.length > 2)
  );

  const numEstrofas = stanzas.length;
  const numVersos = verses.length;
  const nTok = tokens.length;
  const charsTotal = normText.length;

  const counts = new Map();
  for (const tok of tokens) {
    counts.set(tok, (counts.get(tok) ?? 0) + 1);
  }

  const uniqueTok = counts.size;
  let hapax = 0;
  for (const c of counts.values()) {
    if (c === 1) hapax++;
  }

  const lexicalRep = nTok ? 1 - uniqueTok / nTok : 0;
  const hapaxRatio = nTok ? hapax / nTok : 0;

  let titleOverlap = 0;
  if (titleTokens.size > 0) {
    let hits = 0;
    for (const t of titleTokens) {
      if (counts.has(t)) hits++;
    }
    titleOverlap = hits / titleTokens.size;
  }

  const suffixLen = preprocessMeta?.ending_suffix_len ?? 3;
  const stripAccents = preprocessMeta?.ending_accent_strip ?? true;
  const endings = verses
    .map((v) => verseEndingKey(v, suffixLen, stripAccents))
    .filter(Boolean);

  let endingPairRatio = 0;
  let endingUniqueRatio = 1;
  if (endings.length >= 2) {
    const endCounts = new Map();
    for (const e of endings) {
      endCounts.set(e, (endCounts.get(e) ?? 0) + 1);
    }
    let paired = 0;
    for (const c of endCounts.values()) {
      paired += (c * (c - 1)) / 2;
    }
    const maxPairs = (endings.length * (endings.length - 1)) / 2;
    endingPairRatio = maxPairs > 0 ? paired / maxPairs : 0;
    endingUniqueRatio = endCounts.size / endings.length;
  }

  const verseLens = verses.map((v) => extractTokens(v).length);
  const versosPorEstrofa = numEstrofas > 0 ? numVersos / numEstrofas : 0;
  const palabrasPorVerso =
    verseLens.length > 0
      ? verseLens.reduce((a, b) => a + b, 0) / verseLens.length
      : 0;

  let stdPalabrasVerso = 0;
  if (verseLens.length > 1) {
    const mean = palabrasPorVerso;
    const variance =
      verseLens.reduce((acc, v) => acc + (v - mean) ** 2, 0) / verseLens.length;
    stdPalabrasVerso = Math.sqrt(variance);
  }

  let shiftStartEnd = 0;
  if (nTok >= 4) {
    const q = Math.max(1, Math.floor(nTok / 4));
    const sStart = new Set(tokens.slice(0, q));
    const sEnd = new Set(tokens.slice(-q));
    const union = new Set([...sStart, ...sEnd]);
    let inter = 0;
    for (const t of sStart) {
      if (sEnd.has(t)) inter++;
    }
    shiftStartEnd = union.size > 0 ? 1 - inter / union.size : 0;
  }

  return [
    numEstrofas,
    numVersos,
    charsTotal,
    nTok,
    versosPorEstrofa,
    palabrasPorVerso,
    stdPalabrasVerso,
    lexicalRep,
    hapaxRatio,
    titleOverlap,
    endingPairRatio,
    endingUniqueRatio,
    shiftStartEnd,
  ];
}

class OrfeoOnnxScorer {
  constructor({ meta, session, inputName, outputName }) {
    this.meta = meta;
    this.session = session;
    this.inputName = inputName;
    this.outputName = outputName;
  }

  static async create(artifactsDir = path.resolve(__dirname, "artifacts_v1")) {
    const jsonPath = path.join(artifactsDir, "tfidf_svd.json");
    const meta = JSON.parse(fs.readFileSync(jsonPath, "utf8"));

    const onnxFile = meta.onnx_file || "orfeo_destilado_v1.onnx";
    const onnxPath = path.join(artifactsDir, onnxFile);

    const session = await ort.InferenceSession.create(onnxPath, {
      executionProviders: ["cpu"],
    });

    const inputName =
      (session.inputNames && session.inputNames[0]) ||
      Object.keys(session.inputMetadata)[0];
    const outputName =
      (session.outputNames && session.outputNames[0]) ||
      Object.keys(session.outputMetadata)[0];

    return new OrfeoOnnxScorer({ meta, session, inputName, outputName });
  }

  buildFeatureVector(poema) {
    const normText = normNfc(poema.texto ?? "");
    const tokens = extractTokens(normText);

    const tfidfVec = buildTfidfVector(tokens, this.meta.tfidf);
    const svdVec = projectSvd(tfidfVec, this.meta.svd);

    const structRaw = extractStructFeatures(poema, this.meta.preprocess);
    const { mean, scale } = this.meta.struct_scaler;
    const structScaled = structRaw.map((val, idx) => {
      const m = mean[idx] ?? 0;
      const s = scale[idx] ?? 1;
      return s !== 0 ? (val - m) / s : 0;
    });

    const layout = this.meta.feature_layout;
    const totalDim = layout?.total_dim ?? svdVec.length + structScaled.length;
    const features = new Float32Array(totalDim);

    const svdOffset = layout?.svd_offset ?? 0;
    const structOffset = layout?.struct_offset ?? svdVec.length;

    features.set(svdVec, svdOffset);
    for (let i = 0; i < structScaled.length; i++) {
      features[structOffset + i] = structScaled[i];
    }

    return features;
  }

  async scoreBatch(poemas) {
    if (!Array.isArray(poemas) || poemas.length === 0) return [];

    const totalDim = this.meta.feature_layout.total_dim;
    const batchData = new Float32Array(poemas.length * totalDim);

    for (let i = 0; i < poemas.length; i++) {
      const vec = this.buildFeatureVector(poemas[i]);
      batchData.set(vec, i * totalDim);
    }

    const tensor = new ort.Tensor("float32", batchData, [
      poemas.length,
      totalDim,
    ]);
    const results = await this.session.run({ [this.inputName]: tensor });
    const rawData = results[this.outputName].data;
    const targets = this.meta.targets ?? ["eco", "transgresion", "katarsis"];
    const nTargets = targets.length;

    const clamp = (v) => Math.max(0, Math.min(100, Number(v)));

    return poemas.map((_, i) => {
      const base = i * nTargets;
      const scores = {};
      for (let t = 0; t < nTargets; t++) {
        scores[targets[t]] = clamp(rawData[base + t]);
      }
      return {
        model_version: this.meta.model_version ?? "camino-c-v1",
        scores,
      };
    });
  }

  async scoreOne(poema) {
    const [res] = await this.scoreBatch([poema]);
    return res;
  }
}

module.exports = {
  OrfeoOnnxScorer,
  WORD_LOCAL_RE,
};