const express = require('express');
const cors = require('cors');
const path = require('path');
const deployRoutes = require('./src/routes/deployRoutes');
const { errorHandler } = require('./src/middlewares/errorHandler');

const app = express();
const PORT = process.env.PORT || 4000;

app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Shërben skedarët e frontend-it tënd (index.html, style.css, app.js)
app.use(express.static(path.join(__dirname, 'public')));

// Rrugët e API-së së Mini-PaaS
app.use('/api', deployRoutes);



const { startContainerMonitor } = require('./src/services/healthService');

app.use(errorHandler);

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Mini-PaaS Engine aktiv në http://192.168.1.21:${PORT}`);
});