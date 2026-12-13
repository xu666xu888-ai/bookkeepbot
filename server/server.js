require('dotenv').config();

const { createApp } = require('./app');

const app = createApp();
const PORT = process.env.PORT || 3000;

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Server running on http://localhost:${PORT}`);
    console.log(`🗄️  Storage: Firestore${process.env.FIRESTORE_EMULATOR_HOST ? ' (emulator)' : ''}`);
});
