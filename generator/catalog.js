// Halden Skin: the fictional demo brand. Prices and costs in dollars.
// weight = relative popularity on an ordinary day.
// season: 'summer' (SPF) or 'winter' (rich moisturizers) shapes demand through the year.

const STORE = {
  shopName: 'Halden Skin',
  timezone: 'America/New_York',
  currency: 'USD',
};

const CATALOG = [
  // Cleansers
  { sku: 'HS-CLN-GEL', title: 'Gentle Gel Cleanser',           type: 'Cleanser',    price: 24, cost: 7.5,  weight: 9 },
  { sku: 'HS-CLN-BLM', title: 'Oat Milk Cleansing Balm',       type: 'Cleanser',    price: 28, cost: 9.9,  weight: 4 },
  { sku: 'HS-CLN-CLY', title: 'Foaming Clay Cleanser',         type: 'Cleanser',    price: 22, cost: 7.1,  weight: 3 },
  { sku: 'HS-CLN-MIC', title: 'Micellar Water',                type: 'Cleanser',    price: 18, cost: 5.2,  weight: 3 },

  // Serums
  { sku: 'HS-SER-VTC', title: 'Vitamin C Brightening Serum',   type: 'Serum',       price: 42, cost: 12.9,  weight: 10, hero: true },
  { sku: 'HS-SER-HYA', title: 'Hyaluronic Hydra Serum',        type: 'Serum',       price: 36, cost: 10.7,  weight: 5 },
  { sku: 'HS-SER-NIA', title: 'Niacinamide 10% Serum',         type: 'Serum',       price: 32, cost: 8.8,  weight: 5 },
  { sku: 'HS-SER-RET', title: 'Retinal Night Serum',           type: 'Serum',       price: 48, cost: 16.7, weight: 3 },
  { sku: 'HS-SER-PEP', title: 'Peptide Firming Serum',         type: 'Serum',       price: 46, cost: 15.7, weight: 2 },

  // Moisturizers
  { sku: 'HS-MOI-BAR', title: 'Daily Barrier Cream',           type: 'Moisturizer', price: 34, cost: 10.4,  weight: 5, season: 'winter' },
  { sku: 'HS-MOI-CER', title: 'Rich Ceramide Cream',           type: 'Moisturizer', price: 38, cost: 12.5,  weight: 3, season: 'winter' },
  { sku: 'HS-MOI-GEL', title: 'Gel Water Moisturizer',         type: 'Moisturizer', price: 30, cost: 8.7,  weight: 4 },
  { sku: 'HS-MOI-NGT', title: 'Overnight Renewal Night Cream', type: 'Moisturizer', price: 38, cost: 12.2,  weight: 4, priceIncreaseTo: 46 },
  { sku: 'HS-MOI-EYE', title: 'Brightening Eye Cream',         type: 'Moisturizer', price: 36, cost: 10.2,  weight: 2 },

  // SPF
  { sku: 'HS-SPF-INV', title: 'Invisible Daily SPF 40',        type: 'SPF',         price: 32, cost: 9.6,  weight: 5, season: 'summer' },
  { sku: 'HS-SPF-TNT', title: 'Mineral Tinted SPF 30',         type: 'SPF',         price: 34, cost: 10.6,  weight: 3, season: 'summer' },
  { sku: 'HS-SPF-LIP', title: 'SPF 15 Lip Balm',               type: 'SPF',         price: 12, cost: 3.0,  weight: 3, season: 'summer' },

  // Treatments
  { sku: 'HS-TRT-CLY', title: 'Clay Detox Mask',               type: 'Treatment',   price: 26, cost: 7.3,  weight: 2 },
  { sku: 'HS-TRT-OVM', title: 'Overnight Hydrating Mask',      type: 'Treatment',   price: 32, cost: 9.4,  weight: 2 },
  { sku: 'HS-TRT-AHA', title: 'Exfoliating AHA Toner',         type: 'Treatment',   price: 28, cost: 7.8,  weight: 4 },
  { sku: 'HS-TRT-SPT', title: 'Blemish Spot Treatment',        type: 'Treatment',   price: 16, cost: 4.2,  weight: 3 },
  { sku: 'HS-TRT-MST', title: 'Hydrating Face Mist',           type: 'Treatment',   price: 20, cost: 5.5,  weight: 2 },

  // Bundles, launched partway through the year
  { sku: 'HS-BND-AM',  title: 'Morning Routine Set',           type: 'Bundle',      price: 88, cost: 30.0, weight: 3.5, bundle: true },
  { sku: 'HS-BND-PM',  title: 'Night Routine Set',             type: 'Bundle',      price: 96, cost: 34.9, weight: 2.5, bundle: true },
  { sku: 'HS-BND-GLW', title: 'Glow Starter Kit',              type: 'Bundle',      price: 64, cost: 21.2, weight: 3,   bundle: true },
];

module.exports = { STORE, CATALOG };
