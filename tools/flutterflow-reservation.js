// Run from a verified checkout of main. No credentials, publishing or deployment.
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const read = name => readFileSync(join(__dirname, '../functions', name + '.js'), 'utf8').trim();
let source = read('reserveAppointment');
for (const name of ['customers', 'commercialPlans']) {
  const marker = "require('./" + name + "')";
  const body = read(name);
  if (!source.includes(marker) || !body.includes('module.exports = ') || body.includes("require('./")) {
    throw Error('Revisar dependências de ' + name);
  }
  source = source.replace(marker, () => '(() => {\n' +
    body.replace('module.exports = ', 'return ').split('\n').map(line => line ? '  ' + line : '').join('\n') +
    '\n})()');
}
if (source.includes("require('./")) throw Error('Módulo local não incorporado.');
console.log('// Gerado por tools/flutterflow-reservation.js da main de schema-ia/nail-agenda-backend.\n' +
  '// Não editar ou implantar pelo FlutterFlow.\n' + source);
