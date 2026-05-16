// ════════════════════════════════════════════════════════════════
// 🔌 STRIPE CUSTOMER PORTAL — Endpoint Railway
// ════════════════════════════════════════════════════════════════
// Este archivo es para tu servicio de Railway (Node.js + Express).
// NO va en el HTML, va en tu servidor.
//
// Instalación:
//   npm install express stripe firebase-admin cors
//
// Variables de entorno (Railway):
//   STRIPE_SECRET_KEY=sk_live_...
//   FIREBASE_SERVICE_ACCOUNT_JSON=... (el JSON completo del service account, como string)
//   PORT=3000 (Railway lo asigna)
// ════════════════════════════════════════════════════════════════

const express = require('express');
const cors = require('cors');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const admin = require('firebase-admin');

// Inicializar Firebase Admin
if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(
      JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)
    )
  });
}
const db = admin.firestore();

const app = express();
app.use(cors({
  origin: [
    'https://teccapitalweb.github.io',
    'https://www.visionpecuariamx.com',
    'https://visionpecuariamx.com',
    'http://localhost:3000',
    'http://127.0.0.1:5500'
  ]
}));

// IMPORTANTE: NO usar express.json() globalmente porque Stripe webhook
// necesita el body en RAW (sin parsear) para verificar la firma.
// En su lugar, lo aplicamos solo a las rutas que NO son /webhook
app.use((req, res, next) => {
  if (req.originalUrl === '/webhook') {
    next(); // No parsear el webhook
  } else {
    express.json()(req, res, next);
  }
});

// Health check
app.get('/', (req, res) => res.send('Visión Pecuaria Stripe API OK'));

// ────────────────────────────────────────────────────────────────
// POST /create-portal-session
// Genera una URL del Stripe Customer Portal y la devuelve al cliente
// ────────────────────────────────────────────────────────────────
app.post('/create-portal-session', async (req, res) => {
  try {
    // 1. Verificar el token de Firebase para saber quién es
    const authHeader = req.headers.authorization || '';
    const idToken = authHeader.replace('Bearer ', '');
    if (!idToken) return res.status(401).json({ error: 'Sin token' });

    const decoded = await admin.auth().verifyIdToken(idToken);
    const uid = decoded.uid;
    const email = decoded.email;

    // 2. Buscar el customerId de Stripe en Firestore
    const miembroRef = db.collection('miembros').doc(uid);
    const miembroSnap = await miembroRef.get();
    if (!miembroSnap.exists) {
      return res.status(404).json({ error: 'No eres miembro Élite' });
    }
    const miembro = miembroSnap.data();
    let customerId = miembro.stripeCustomerId;

    // 3. Si no tiene customerId, buscarlo por email
    if (!customerId) {
      const customers = await stripe.customers.list({ email, limit: 1 });
      if (customers.data.length > 0) {
        customerId = customers.data[0].id;
        // Guardar para futuras llamadas
        await miembroRef.update({ stripeCustomerId: customerId });
      } else {
        return res.status(404).json({ error: 'No encontramos tu cliente en Stripe' });
      }
    }

    // 4. Crear sesión del Customer Portal
    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: req.body.returnUrl || 'https://teccapitalweb.github.io/VisionPecuaria/'
    });

    res.json({ url: session.url });
  } catch (e) {
    console.error('Error en create-portal-session:', e);
    res.status(500).json({ error: e.message });
  }
});

// ────────────────────────────────────────────────────────────────
// POST /webhook
// Recibe eventos de Stripe (cancelación, renovación, fallos)
// ────────────────────────────────────────────────────────────────
app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error('Webhook signature error:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    // 🛑 CANCELACIÓN EN PORTAL
    if (event.type === 'customer.subscription.updated') {
      const sub = event.data.object;
      if (sub.cancel_at_period_end === true) {
        const customerId = sub.customer;
        // Buscar al usuario por customerId
        const qs = await db.collection('miembros')
          .where('stripeCustomerId', '==', customerId).limit(1).get();
        if (!qs.empty) {
          const doc = qs.docs[0];
          const periodEnd = new Date(sub.current_period_end * 1000);
          await doc.ref.update({
            cancelado: true,
            fechaCancelacion: admin.firestore.FieldValue.serverTimestamp(),
            fechaFin: admin.firestore.Timestamp.fromDate(periodEnd)
          });
          console.log('✅ Cancelación registrada para', doc.id);
        }
      } else if (sub.cancel_at_period_end === false) {
        // REACTIVACIÓN
        const customerId = sub.customer;
        const qs = await db.collection('miembros')
          .where('stripeCustomerId', '==', customerId).limit(1).get();
        if (!qs.empty) {
          const doc = qs.docs[0];
          await doc.ref.update({
            cancelado: false,
            fechaCancelacion: admin.firestore.FieldValue.delete(),
            fechaFin: admin.firestore.FieldValue.delete()
          });
          console.log('✅ Reactivación registrada para', doc.id);
        }
      }
    }

    // 💳 PAGO EXITOSO (renovación)
    if (event.type === 'invoice.payment_succeeded') {
      const inv = event.data.object;
      const customerId = inv.customer;
      const qs = await db.collection('miembros')
        .where('stripeCustomerId', '==', customerId).limit(1).get();
      if (!qs.empty) {
        const doc = qs.docs[0];
        await doc.ref.update({
          fechaUltimaActivacion: new Date().toISOString(),
          estado: 'activo',
          cancelado: false
        });
        console.log('✅ Renovación registrada para', doc.id);
      }
    }

    // 🚪 SUSCRIPCIÓN ELIMINADA (al llegar fechaFin)
    if (event.type === 'customer.subscription.deleted') {
      const sub = event.data.object;
      const customerId = sub.customer;
      const qs = await db.collection('miembros')
        .where('stripeCustomerId', '==', customerId).limit(1).get();
      if (!qs.empty) {
        const doc = qs.docs[0];
        // El usuario se mueve a FREE (mantenemos miembro pero estado=cancelado)
        await doc.ref.update({
          estado: 'cancelado',
          cancelado: true,
          fechaFin: admin.firestore.Timestamp.now()
        });
        console.log('✅ Suscripción terminada para', doc.id);
      }
    }

    res.json({ received: true });
  } catch (e) {
    console.error('Error procesando webhook:', e);
    res.status(500).json({ error: e.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🐂 Visión Pecuaria Stripe API en puerto ${PORT}`);
});
