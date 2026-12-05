// Which backend the app talks to. Classic script, loaded before js/app.js.
//   'server' = the Node server on the Mac (/api/...). This is the default, and what public/ uses.
//   'local'  = no server at all: on-device recogniser + IndexedDB. tools/build-static.mjs writes dist/config.js with this value.
// ?backend=local|server in the URL overrides it for testing.
window.SNAPSAY = { backend: 'server' };
