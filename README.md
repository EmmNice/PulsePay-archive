# PulsePay 💳

A modern, secure, and feature-rich digital wallet and payment platform built with bank-grade security standards.

![Version](https://img.shields.io/badge/version-1.0.0-blue.svg)
![License](https://img.shields.io/badge/license-MIT-green.svg)
![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)

## 🌟 Overview

PulsePay is a comprehensive fintech platform that provides digital wallet services, virtual card management, subscription handling, and secure payment processing. Built with modern web technologies and following industry best practices for security and compliance.

### Key Features

- 💰 **Digital Wallet** - Secure money storage and management
- 💳 **Virtual Cards** - Create and manage virtual debit cards
- 🔄 **Subscriptions** - Recurring payment management
- 🏦 **Vault System** - Savings vault with interest accrual
- 👤 **KYC Integration** - Multi-tier verification system
- 🔐 **Bank-Grade Security** - Advanced authentication and encryption
- 📊 **Admin Dashboard** - Comprehensive management tools
- 🤖 **AI Support** - Intelligent customer support assistant (PulseAssist)
- 📱 **Device Authentication** - Secure device binding and management
- 💸 **Payment Integration** - Monnify and Paystack support

## 🏗️ Architecture

### Tech Stack

**Frontend:**
- React 18 with TypeScript
- Tailwind CSS for styling
- Radix UI components
- TanStack Query for state management
- Wouter for routing
- Framer Motion for animations
- Recharts for data visualization

**Backend:**
- Node.js (>=20)
- Express.js
- TypeScript
- Drizzle ORM
- PostgreSQL (Neon)
- Passport.js for authentication
- WebSocket support

**Security:**
- bcrypt for password hashing
- AES-256-GCM encryption for PII
- HMAC-SHA512 webhook verification
- Rate limiting and account lockout
- Session management with secure cookies
- Device fingerprinting

**Payment Providers:**
- Monnify (virtual accounts & webhooks)
- Paystack (card payments)
- Allawee (virtual card issuance)

**AI/ML:**
- Google Gemini API for customer support

**Email:**
- Resend for transactional emails

## 📋 Prerequisites

Before you begin, ensure you have the following installed:

- Node.js >= 20.x
- npm or yarn
- PostgreSQL database (or Neon account)
- Git

## 🚀 Quick Start

### 1. Clone the Repository

```bash
git clone https://github.com/EmmNice/PulsePay.git
cd PulsePay
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Environment Setup

Create a `.env` file in the root directory with the following variables:

```env
# Database
PRIMARY_DATABASE_URL=postgresql://user:password@host:port/database

# Session
SESSION_SECRET=your-64-char-hex-secret

# Payment Providers
MONNIFY_API_KEY=your-monnify-api-key
MONNIFY_SECRET_KEY=your-monnify-secret-key
MONNIFY_CONTRACT_CODE=your-contract-code
MONNIFY_BASE_URL=https://sandbox.monnify.com

PAYSTACK_SECRET_KEY=your-paystack-secret-key

# Virtual Cards
ALLAWEE_API_KEY=your-allawee-api-key
ALLAWEE_BASE_URL=https://api.allawee.com

# Email
RESEND_API_KEY=your-resend-api-key
RESEND_FROM_EMAIL=noreply@yourdomain.com

# AI Support
GEMINI_API_KEY=your-gemini-api-key

# Security
KYC_ENCRYPTION_KEY=your-64-char-hex-encryption-key

# Admin Bootstrap
BOOTSTRAP_ADMIN_ID=your-admin-user-id

# Environment
NODE_ENV=development
```

See [Environment Setup Guide](./docs/environment-setup.md) for detailed configuration instructions.

### 4. Database Setup

```bash
# Push database schema
npm run db:push

# Optional: Seed database with test data
npm run seed
```

### 5. Run Development Server

```bash
npm run dev
```

The application will be available at `http://localhost:5000`

### 6. Build for Production

```bash
npm run build
npm start
```

## 📚 Documentation

- [Environment Setup Guide](./docs/environment-setup.md) - Detailed environment configuration
- [API Documentation](./docs/api-documentation.md) - Complete API reference
- [Deployment Guide](./docs/deployment.md) - Production deployment instructions
- [User Guide](./docs/user-guide.md) - End-user documentation
- [Admin Guide](./docs/admin-guide.md) - Admin panel documentation
- [Security Guide](./docs/security.md) - Security best practices
- [Secret Rotation](./docs/rotate-secrets.md) - API key rotation procedures
- [Contributing Guide](./docs/contributing.md) - How to contribute

## 🔒 Security

PulsePay implements bank-grade security measures:

- ✅ **Encryption at Rest** - AES-256-GCM for sensitive PII
- ✅ **Password Security** - bcrypt with 12 rounds
- ✅ **Account Lockout** - Automatic lockout after failed attempts
- ✅ **Rate Limiting** - Protection against brute force attacks
- ✅ **Device Binding** - Secure device authentication
- ✅ **Session Management** - Hardened cookies and session handling
- ✅ **Webhook Verification** - HMAC signature validation
- ✅ **SQL Injection Protection** - Parameterized queries via Drizzle ORM
- ✅ **RBAC** - Role-based access control
- ✅ **Audit Logging** - Comprehensive security telemetry

A full security audit was completed on June 25, 2026. See [SECURITY_AUDIT.md](./SECURITY_AUDIT.md) for details.

## 🧪 Testing

```bash
# Run type checking
npm run check

# Run tests (when available)
npm test
```

## 📦 Project Structure

```
PulsePay/
├── client/                 # Frontend React application
│   ├── src/
│   │   ├── components/    # Reusable UI components
│   │   ├── pages/         # Page components
│   │   ├── hooks/         # Custom React hooks
│   │   └── lib/           # Utilities and helpers
│   ├── public/            # Static assets
│   └── index.html         # Entry HTML
├── server/                # Backend Express application
│   ├── routes.ts          # API route definitions
│   ├── db.ts              # Database configuration
│   ├── index.ts           # Server entry point
│   ├── auth/              # Authentication logic
│   ├── integrations/      # Payment provider integrations
│   └── ...                # Other server modules
├── shared/                # Shared types and schemas
├── docs/                  # Documentation
├── scripts/               # Build and utility scripts
├── package.json
├── tsconfig.json
├── vite.config.ts
└── drizzle.config.ts
```

## 🌐 API Endpoints

### Authentication
- `POST /api/auth/register` - User registration
- `POST /api/auth/login` - User login
- `POST /api/auth/logout` - User logout
- `GET /api/auth/user` - Get current user

### Wallet
- `GET /api/wallet` - Get wallet balance
- `POST /api/wallet/fund` - Fund wallet
- `POST /api/wallet/transfer` - Transfer funds

### Cards
- `GET /api/cards` - List virtual cards
- `POST /api/cards` - Create virtual card
- `DELETE /api/cards/:id` - Delete card

### Subscriptions
- `GET /api/subscriptions` - List subscriptions
- `POST /api/subscriptions` - Create subscription
- `DELETE /api/subscriptions/:id` - Cancel subscription

See [API Documentation](./docs/api-documentation.md) for complete reference.

## 🤝 Contributing

We welcome contributions! Please see our [Contributing Guide](./docs/contributing.md) for details.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add some amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## 👥 Team

- **Developer** - [EmmNice](https://github.com/EmmNice)

## 🙏 Acknowledgments

- Monnify for payment infrastructure
- Paystack for card processing
- Allawee for virtual card services
- Google Gemini for AI capabilities
- Resend for email delivery

## 📞 Support

For support, email support@pulsepay.com or join our community chat.

## 🗺️ Roadmap

- [ ] Mobile app (React Native)
- [ ] Multi-currency support
- [ ] Crypto wallet integration
- [ ] Advanced analytics dashboard
- [ ] Bill payment integration
- [ ] Merchant API

---

**Built with ❤️ by the PulsePay Team**
