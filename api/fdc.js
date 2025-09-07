// Vercel Serverless Function (Edge or Node). One file, two endpoints:
//   GET /api/fdc/search?q=banana
//   GET /api/fdc/food?id=123456
//
// Set your env var: FDC_API_KEY
import { fetch } from 'undici';

const FDC_BASE = 'https://api.nal.usda.gov/fdc/v1';

function energyKcalFromNutrients(arr = []) {
  let kcal = null;
  for (const n of arr) {
    const name = (n.nutrientName || n.nutrient?.name || '').toLowerCase();
    const unit = (n.unitName || n.nutrient?.unitName || '').toLowerCase();
    const amount = typeof n.value === 'number' ? n.value : n.amount;
    if (!amount) continue;
    if (name.includes('energy') && unit === 'kcal') { kcal = amount; break; }
    if (name.includes('energy') && unit === 'kj')   { kcal = amount * 0.239006; break; }
    if ((n.nutrientId === 1008 || n.nutrient?.id === 1008) && typeof amount === 'number') {
      kcal = amount; break;
    }
  }
  return typeof kcal === 'number' ? Math.max(0, kcal) : null;
}

function lookupGrams(arr = [], targetIds = []) {
  for (const n of arr) {
    const id = n.nutrientId ?? n.nutrient?.id;
    const amount = typeof n.value === 'number' ? n.value : n.amount;
    const unit = (n.unitName || n.nutrient?.unitName || '').toLowerCase();
    if (targetIds.includes(id) && typeof amount === 'number') {
      return unit === 'g' ? amount : amount;
    }
  }
  return null;
}

function brandOf(food) {
  return food.brandOwner || food.brandName || undefined;
}

function per100gFromLabel(food) {
  const size = food.servingSize;
  const unit = (food.servingSizeUnit || '').toLowerCase();
  const LN = food.labelNutrients || {};
  if (!size || unit !== 'g') return null;

  const kcal = LN.calories?.value;
  const protein = LN.protein?.value;
  const carbs = LN.carbohydrates?.value;
  const fat = LN.fat?.value;

  const scale = 100 / size;
  return {
    kcalPer100g: typeof kcal === 'number' ? kcal * scale : null,
    proteinPer100g: typeof protein === 'number' ? protein * scale : null,
    carbsPer100g: typeof carbs === 'number' ? carbs * scale : null,
    fatPer100g: typeof fat === 'number' ? fat * scale : null,
    servingGrams: size
  };
}

function per100gFromFoodNutrients(food) {
  const arr = food.foodNutrients || [];
  const kcal = energyKcalFromNutrients(arr);
  const protein = lookupGrams(arr, [1003]);
  const carbs = lookupGrams(arr, [1005]);
  const fat = lookupGrams(arr, [1004]);
  return {
    kcalPer100g: kcal,
    proteinPer100g: protein,
    carbsPer100g: carbs,
    fatPer100g: fat,
    servingGrams: undefined
  };
}

function normalizeDetails(food) {
  let per = null;
  if (food.dataType === 'Branded' && food.labelNutrients && food.servingSize && (food.servingSizeUnit || '').toLowerCase() === 'g') {
    per = per100gFromLabel(food);
  }
  if (!per || per.kcalPer100g == null) {
    per = per100gFromFoodNutrients(food);
  }

  return {
    provider: 'fdc',
    providerId: String(food.fdcId),
    name: food.description,
    brand: brandOf(food),
    nutrients: {
      kcalPer100g: per.kcalPer100g ?? 0,
      proteinPer100g: per.proteinPer100g ?? null,
      carbsPer100g: per.carbsPer100g ?? null,
      fatPer100g: per.fatPer100g ?? null
    },
    servingGrams: per.servingGrams ?? null
  };
}

export default async function handler(req, res) {
  try {
    const key = process.env.FDC_API_KEY;
    if (!key) return res.status(500).json({ error: 'Missing FDC_API_KEY' });

    const url = new URL(req.url, 'http://x');
    const pathname = url.pathname;
    const q = url.searchParams.get('q');
    const id = url.searchParams.get('id');

    if (pathname.endsWith('/search')) {
      if (!q) return res.status(400).json({ error: 'Missing q' });

      const searchURL = new URL(`${FDC_BASE}/foods/search`);
      searchURL.searchParams.set('api_key', key);
      searchURL.searchParams.set('query', q);
      searchURL.searchParams.set('pageSize', '25');
      searchURL.searchParams.set('dataType', 'Branded,Foundation,SR Legacy,Survey (FNDDS)');

      const f = await fetch(searchURL, { headers: { 'Accept': 'application/json' } });
      if (!f.ok) return res.status(f.status).json({ error: 'FDC search failed' });
      const json = await f.json();

      const items = (json.foods || []).map(food => {
        let kcal = null;
        if (food.dataType === 'Branded' && food.labelNutrients?.calories?.value && food.servingSize && (food.servingSizeUnit || '').toLowerCase() === 'g') {
          const per = per100gFromLabel(food);
          kcal = per?.kcalPer100g ?? null;
        }
        if (kcal == null) {
          kcal = energyKcalFromNutrients(food.foodNutrients || []);
        }
        return {
          id: `fdc:${food.fdcId}`,
          provider: 'fdc',
          providerId: String(food.fdcId),
          name: food.description,
          brand: brandOf(food) || null,
          kcalPer100g: typeof kcal === 'number' ? Math.round(kcal) : 0
        };
      });

      return res.status(200).json(items);
    }

    if (pathname.endsWith('/food')) {
      if (!id) return res.status(400).json({ error: 'Missing id' });

      const detailURL = new URL(`${FDC_BASE}/food/${id}`);
      detailURL.searchParams.set('api_key', key);

      const f = await fetch(detailURL, { headers: { 'Accept': 'application/json' } });
      if (!f.ok) return res.status(f.status).json({ error: 'FDC detail failed' });
      const food = await f.json();

      const normalized = normalizeDetails(food);
      return res.status(200).json(normalized);
    }

    return res.status(404).json({ error: 'Not found' });
  } catch (e) {
    return res.status(500).json({ error: 'Server error', detail: String(e) });
  }
}
