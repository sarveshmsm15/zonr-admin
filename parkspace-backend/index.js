'use strict';
// The former unauthenticated Firebase mail handler is deliberately disabled.
// Run the authenticated ZONR API with npm start instead.
module.exports = {};
if (require.main === module) {
  console.error('Legacy Firebase entry point disabled. Start the authenticated ZONR API.');
  process.exitCode = 1;
}
