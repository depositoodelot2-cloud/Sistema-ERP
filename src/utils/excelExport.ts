import * as XLSX from 'xlsx';
import { Category, Product, UnitType } from '../types';
import {
  getStoredCategories,
  getStoredProducts,
  saveStoredCategories,
  saveStoredProducts,
} from './storage';
import { formatDateTime } from './formatters';

function autoFitColumns(rows: Record<string, unknown>[], headers: string[]): XLSX.ColInfo[] {
  return headers.map((header) => {
    let maxLen = header.length;
    for (const row of rows) {
      const val = row[header];
      const str = val === null || val === undefined ? '' : String(val);
      if (str.length > maxLen) {
        maxLen = str.length;
      }
    }
    return { wch: Math.min(Math.max(maxLen + 3, 10), 45) };
  });
}

export function exportProductsToExcel(): string {
  const products = getStoredProducts();
  const categories = getStoredCategories();
  const categoryMap = new Map(categories.map((c) => [c.id, c.name]));

  const headers = [
    'Código',
    'Cód. Barras',
    'Nome',
    'Categoria',
    'Custo (R$)',
    'Venda (R$)',
    'Estoque',
    'Estoque Mínimo',
    'Unidade',
    'Descrição',
    'Atualizado em',
  ];

  const rows = products.map((p) => ({
    'Código': p.code,
    'Cód. Barras': p.barcode || '',
    'Nome': p.name,
    'Categoria': categoryMap.get(p.category) || 'Geral',
    'Custo (R$)': Number(p.costPrice.toFixed(2)),
    'Venda (R$)': Number(p.sellPrice.toFixed(2)),
    'Estoque': p.stock,
    'Estoque Mínimo': p.minStock,
    'Unidade': p.unit.toUpperCase(),
    'Descrição': p.description || '',
    'Atualizado em': p.updatedAt ? formatDateTime(p.updatedAt) : '',
  }));

  const safeRows =
    rows.length > 0
      ? rows
      : [
          headers.reduce<Record<string, unknown>>((acc, h) => {
            acc[h] = '';
            return acc;
          }, {}),
        ];

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(safeRows, { header: headers });
  ws['!cols'] = autoFitColumns(safeRows, headers);
  XLSX.utils.book_append_sheet(wb, ws, 'Produtos');

  const fileName = `produtos_deposito_odelot_${new Date().toISOString().split('T')[0]}.xlsx`;
  XLSX.writeFile(wb, fileName);
  return fileName;
}

function normalizeHeaderKey(key: string): string {
  return key
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\(r\$\)/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function parseExcelNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : fallback;
  }
  if (typeof value !== 'string') return fallback;

  const trimmed = value.trim();
  if (!trimmed) return fallback;

  // Remove currency symbols and spaces
  let cleaned = trimmed.replace(/[R$\s]/g, '');

  // Handle Brazilian number format (e.g. 1.234,56 or 12,50) vs US (1,234.56 or 12.50)
  if (cleaned.includes(',') && cleaned.includes('.')) {
    if (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')) {
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  } else if (cleaned.includes(',')) {
    cleaned = cleaned.replace(',', '.');
  }

  const parsed = parseFloat(cleaned);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const VALID_UNITS: UnitType[] = ['un', 'kg', 'cx', 'lt', 'pct', 'm', 'par'];

function parseUnit(value: unknown): UnitType {
  const raw = String(value ?? '')
    .trim()
    .toLowerCase();
  if ((VALID_UNITS as string[]).includes(raw)) {
    return raw as UnitType;
  }
  if (raw === 'und' || raw === 'unid' || raw === 'unidade') return 'un';
  if (raw === 'caixa') return 'cx';
  if (raw === 'l' || raw === 'litro' || raw === 'litros') return 'lt';
  if (raw === 'pacote') return 'pct';
  if (raw === 'metro' || raw === 'metros' || raw === 'mt') return 'm';
  if (raw === 'quilo' || raw === 'quilos') return 'kg';
  return 'un';
}

function getField(normalizedRow: Record<string, unknown>, candidates: string[]): unknown {
  for (const candidate of candidates) {
    if (normalizedRow[candidate] !== undefined && normalizedRow[candidate] !== '') {
      return normalizedRow[candidate];
    }
  }
  return undefined;
}

export interface ImportProductsResult {
  createdCount: number;
  updatedCount: number;
  totalProcessed: number;
  categoriesCreated: number;
}

const CATEGORY_COLORS = ['#2563eb', '#ea580c', '#059669', '#7c3aed', '#db2777', '#0891b2'];

export async function importProductsFromExcel(file: File): Promise<ImportProductsResult> {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array' });

  const sheetName =
    workbook.SheetNames.find((name) => normalizeHeaderKey(name) === 'produtos') ||
    workbook.SheetNames[0];

  if (!sheetName) {
    throw new Error('Planilha vazia.');
  }

  const worksheet = workbook.Sheets[sheetName];
  const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(worksheet, { defval: '' });

  if (!rawRows || rawRows.length === 0) {
    throw new Error('Nenhuma linha encontrada na planilha.');
  }

  const existingProducts = getStoredProducts();
  const productsCopy: Product[] = [...existingProducts];
  const categories: Category[] = [...getStoredCategories()];
  let categoriesCreated = 0;
  let createdCount = 0;
  let updatedCount = 0;

  const usedCodes = new Set(productsCopy.map((p) => p.code.trim()));
  const generateUniqueCode = (): string => {
    let candidate = '';
    do {
      candidate = Math.floor(10000 + Math.random() * 90000).toString();
    } while (usedCodes.has(candidate));
    usedCodes.add(candidate);
    return candidate;
  };

  const resolveCategoryId = (rawCategoryName: unknown): string => {
    const catName = String(rawCategoryName ?? '').trim();
    if (!catName) {
      return categories[0]?.id || 'cat-1';
    }
    const normalizedTarget = normalizeHeaderKey(catName);
    const existing = categories.find((c) => normalizeHeaderKey(c.name) === normalizedTarget);
    if (existing) {
      return existing.id;
    }

    if (normalizedTarget === 'geral' && categories.length > 0) {
      return categories[0].id;
    }

    const newCategory: Category = {
      id: `cat-${Date.now()}-${categories.length + 1}`,
      name: catName,
      color: CATEGORY_COLORS[categories.length % CATEGORY_COLORS.length],
    };
    categories.push(newCategory);
    categoriesCreated++;
    return newCategory.id;
  };

  const now = new Date().toISOString();

  for (let i = 0; i < rawRows.length; i++) {
    const rawRow = rawRows[i];
    const normRow: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawRow)) {
      normRow[normalizeHeaderKey(k)] = v;
    }

    const nameVal = getField(normRow, ['nome', 'produto', 'descricaoproduto', 'item', 'name', 'titulo']);
    const productName = String(nameVal ?? '').trim();
    if (!productName) {
      continue;
    }

    const rawCode = getField(normRow, ['codigo', 'cod', 'sku', 'code', 'id']);
    const cleanCode = String(rawCode ?? '').trim().replace(/^#/, '');

    const rawBarcode = getField(normRow, ['codbarras', 'codigobarras', 'codigodebarras', 'ean', 'gtin', 'barcode']);
    const barcode = String(rawBarcode ?? '').trim();

    const rawCategory = getField(normRow, ['categoria', 'grupo', 'secao', 'category']);
    const categoryId = resolveCategoryId(rawCategory);

    const rawCost = getField(normRow, ['custo', 'precodecusto', 'precocusto', 'valorcusto', 'costprice', 'cost']);
    const costPrice = Math.max(0, parseExcelNumber(rawCost, 0));

    const rawSell = getField(normRow, ['venda', 'precodevenda', 'precovenda', 'preco', 'valorvenda', 'valor', 'sellprice', 'price']);
    const sellPrice = Math.max(0, parseExcelNumber(rawSell, 0));

    const rawStock = getField(normRow, ['estoque', 'estoqueatual', 'quantidade', 'qtd', 'saldo', 'stock']);
    const stock = Math.max(0, parseExcelNumber(rawStock, 0));

    const rawMinStock = getField(normRow, ['estoqueminimo', 'minimo', 'minstock', 'qtdminima']);
    const minStock = Math.max(0, parseExcelNumber(rawMinStock, 0));

    const rawUnit = getField(normRow, ['unidade', 'un', 'und', 'unit']);
    const unit = parseUnit(rawUnit);

    const rawDesc = getField(normRow, ['descricao', 'obs', 'observacao', 'detalhes', 'description']);
    const description = String(rawDesc ?? '').trim();

    // Match existing product by code, barcode, or exact normalized name
    const existingIndex = productsCopy.findIndex((p) => {
      if (cleanCode && p.code.trim() === cleanCode) return true;
      if (barcode && p.barcode && p.barcode.trim() === barcode) return true;
      if (!cleanCode && !barcode && normalizeHeaderKey(p.name) === normalizeHeaderKey(productName)) {
        return true;
      }
      return false;
    });

    if (existingIndex >= 0) {
      const existing = productsCopy[existingIndex];
      productsCopy[existingIndex] = {
        ...existing,
        code: cleanCode || existing.code,
        barcode: barcode || existing.barcode,
        name: productName,
        description: description || existing.description,
        category: rawCategory !== undefined ? categoryId : existing.category,
        costPrice: rawCost !== undefined ? costPrice : existing.costPrice,
        sellPrice: rawSell !== undefined ? sellPrice : existing.sellPrice,
        stock: rawStock !== undefined ? stock : existing.stock,
        minStock: rawMinStock !== undefined ? minStock : existing.minStock,
        unit: rawUnit !== undefined ? unit : existing.unit,
        updatedAt: now,
      };
      updatedCount++;
    } else {
      const finalCode = cleanCode && !usedCodes.has(cleanCode) ? cleanCode : generateUniqueCode();
      usedCodes.add(finalCode);

      productsCopy.push({
        id: `prod-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
        code: finalCode,
        barcode,
        name: productName,
        description,
        category: categoryId,
        costPrice,
        sellPrice,
        stock,
        minStock,
        unit,
        createdAt: now,
        updatedAt: now,
      });
      createdCount++;
    }
  }

  const totalProcessed = createdCount + updatedCount;
  if (totalProcessed === 0) {
    throw new Error('Nenhum produto válido encontrado na planilha.');
  }

  if (categoriesCreated > 0) {
    saveStoredCategories(categories);
  }
  saveStoredProducts(productsCopy);

  return {
    createdCount,
    updatedCount,
    totalProcessed,
    categoriesCreated,
  };
}
