const onnxModule = require('./services/onnxScorer');
const OrfeoOnnxScorer =
  typeof onnxModule === 'function'
    ? onnxModule
    : onnxModule.OrfeoOnnxScorer || onnxModule.default;

const extractFeaturesMap = onnxModule.extractFeaturesMap;

async function main() {
  if (typeof OrfeoOnnxScorer !== 'function') {
    throw new Error(`Export inesperado en services/onnxScorer.js: ${Object.keys(onnxModule)}`);
  }

  const scorer = new OrfeoOnnxScorer();
  await scorer.init();

  const sample = [
    'Corrido el cortinaje,',
    'desde el balcón de enfrente vi su cuarto.',
    '',
    'La lámpara dormía sobre el muro',
    'y el aire repetía su mensaje.',
  ].join('\n');

  const features = typeof extractFeaturesMap === 'function' ? extractFeaturesMap(sample) : null;
  const scores = await scorer.scoreText(sample);

  console.log('Model:', scorer.modelFile, '| Input:', scorer.inputName);
  if (features) console.log('Features:', features);
  console.log('Scores:', scores);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});