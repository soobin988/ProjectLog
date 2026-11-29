const common = require('./common');
const styles = require('./styles');
const depth = require('./depth');
const experts = Object.fromEntries(['general','code','error','github','archive','ui','illustration','erd','document','data','mixed'].map(type => [type, require('./' + type)]));
function composePrompt(type, style, analysisDepth = 'normal') {
  if (!experts[type] || !styles.modes[style] || !depth.modes[analysisDepth]) throw new Error('Invalid prompt selection');
  return { instructions: [common.text, experts[type].text, styles.modes[style].trim(), depth.modes[analysisDepth]].join('\n\n'),
    version: `common@${common.version};${type}@${experts[type].version};styles@${styles.version};depth@${depth.version}` };
}
module.exports = { composePrompt };
