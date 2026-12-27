'use strict';
const { migrate, close } = require('./db');
migrate().then(() => close()).catch((err) => { console.error(err.message); process.exit(1); });
