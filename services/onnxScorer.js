const fs = require('fs');
const path = require('path');
const ort = require('onnxruntime-node');

const WORD_RE = /[a-záéíóúüñ]+/gi;
const VOWEL_GROUP_RE = /[aeiouáéíóúü]+/gi;
const PUNCT_RE = /[,.;:!?¡¿…—\-]/g;

const DEFAULT_FEATURES = [
  'chars',
  'words',
  'verses',
  'stanzas',
  'avg_chars_per_verse',
  'short_verse_ratio',
  'lexical_diversity',
  'exclamation_density',
  'question_density',
  'punctuation_density',
  'uppercase_ratio',
  'avg_syllables_per_word',
  'ending_echo_ratio',
];

function normNfc(text) {
  return String(text || '')
    .normalize('NFC')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n[ \t]*\n+/g, '\n\n')
    .trim();
}

function extractFeaturesMap(text) {
  const t = normNfc(text);
  const chars = t.length;
  const words = t.match(WORD_RE) || [];
  const nWords = words.length;

  const verses = t.split('\n').map((v) => v.trim()).filter(Boolean);
  const nVerses = verses.length;

  const stanzas = t.split('\n\n').map((e) => e.trim()).filter(Boolean);
  const nStanzas = stanzas.length;

  const avgCharsPerVerse = chars / Math.max(nVerses, 1);
  const shortVerseRatio = verses.filter((v) => v.length < 35).length / Math.max(nVerses, 1);

  const lowerWords = words.map((w) => w.toLowerCase());
  const lexicalDiversity = new Set(lowerWords).size / Math.max(nWords, 1);

  const denomChars = Math.max(chars, 1);
  const exclamationDensity = (((t.match(/!/g) || []).length + (t.match(/¡/g) || []).length) / denomChars) * 100;
  const questionDensity = (((t.match(/\?/g) || []).length + (t.match(/¿/g) || []).length) / denomChars) * 100;
  const punctuationDensity = ((t.match(PUNCT_RE) || []).length / denomChars) * 100;

  const alphaChars = [...t].filter((c) => /\p{L}/u.test(c));
  const upperChars = alphaChars.filter((c) => c === c.toUpperCase() && c !== c.toLowerCase()).length;
  const uppercaseRatio = upperChars / Math.max(alphaChars.length, 1);

  const syllables = words.reduce((acc, w) => acc + Math.max(1, (w.match(VOWEL_GROUP_RE) || []).length), 0);
  const avgSyllablesPerWord = syllables / Math.max(nWords, 1);

  const endings = verses.filter((v) => v.length >= 3).map((v) => v.slice(-3).toLowerCase());
  const endingEchoRatio = endings.length >= 2 ? 1 - new Set(endings).size / endings.length : 0;

  const map = {
    chars,
    words: nWords,
    verses: nVerses,
    stanzas: nStanzas,
    avg_chars_per_verse: avgCharsPerVerse,
    short_verse_ratio: shortVerseRatio,
    lexical_diversity: lexicalDiversity,
    exclamation_density: exclamationDensity,
    question_density: questionDensity,
    punctuation_density: punctuationDensity,
    uppercase_ratio: uppercaseRatio,
    avg_syllables_per_word: avgSyllablesPerWord,
    ending_echo_ratio: endingEchoRatio,
  };

  for (const k of Object.keys(map)) {
    if (!Number.isFinite(map[k])) map[k] = 0;
  }
  return map;
}

class OrfeoOnnxScorer {
  constructor(artifactsDir = path.join(__dirname, '..', 'artifacts_onnx')) {
    const contractPath = path.join(artifactsDir, 'feature_contract.json');
    const contract = fs.existsSync(contractPath)
      ? JSON.parse(fs.readFileSync(contractPath, 'utf8'))
      : {};

    this.modelFile = contract.model_file || 'orfeo_clasico_rae_v2.onnx';
    this.modelPath = path.join(artifactsDir, this.modelFile);
    this.featureNames = contract.feature_names || DEFAULT_FEATURES;
    this.targets = contract.targets || ['eco', 'transgresion', 'katarsis'];
    const [clipMin, clipMax] = contract.clip_range || [0, 100];
    this.clipMin = Number(clipMin);
    this.clipMax = Number(clipMax);
    this.inputName = contract.input_name || 'features';
    this.session = null;
  }

  async init() {
    if (this.session) return;
    this.session = await ort.InferenceSession.create(this.modelPath, {
      executionProviders: ['cpu'],
    });
    if (this.session.inputNames && this.session.inputNames.length > 0) {
      this.inputName = this.session.inputNames[0];
    }
  }

  async scoreText(texto) {
    await this.init();

    const featMap = extractFeaturesMap(texto);
    const vector = Float32Array.from(this.featureNames.map((name) => Number(featMap[name] || 0)));
    const tensor = new ort.Tensor('float32', vector, [1, vector.length]);

    const outputs = await this.session.run({ [this.inputName]: tensor });
    const outputName = this.session.outputNames[0];
    const raw = outputs[outputName].data;

    const clip = (v) => Math.min(this.clipMax, Math.max(this.clipMin, Number(v)));
    const scores = {};
    this.targets.forEach((target, i) => {
      scores[target] = Number(clip(raw[i]).toFixed(2));
    });

    return {
      eco: scores.eco ?? 0,
      transgresion: scores.transgresion ?? 0,
      katarsis: scores.katarsis ?? 0,
      scores,
      model_file: this.modelFile,
      clip_range: [this.clipMin, this.clipMax],
    };
  }
}

module.exports = { OrfeoOnnxScorer, extractFeaturesMap };