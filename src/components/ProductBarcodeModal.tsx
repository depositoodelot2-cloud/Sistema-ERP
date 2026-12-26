import React, { useEffect, useRef, useState } from 'react';
import { Barcode, Check, X } from 'lucide-react';
import { clearProductSearchCache } from '../lib/firestoreProductService';
import { Product } from '../types';
import { playScannerBeep, validateBarcode } from '../utils/barcodeValidator';
import { formatProductCode } from '../utils/formatters';
import { getStoredSettings, updateProductBarcodeLocalAndCloud } from '../utils/storage';
import { BarcodeScannerModal } from './BarcodeScannerModal';

interface ProductBarcodeModalProps {
  isOpen: boolean;
  onClose: () => void;
  product: Product | null;
  onSuccess?: (updatedProduct: Product) => void;
}

export const ProductBarcodeModal: React.FC<ProductBarcodeModalProps> = ({
  isOpen,
  onClose,
  product,
  onSuccess,
}) => {
  const [barcode, setBarcode] = useState('');
  const [scannerOpen, setScannerOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (isOpen && product) {
      setBarcode(product.barcode || '');
      const timer = window.setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 40);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [isOpen, product]);

  if (!isOpen || !product) return null;

  const trimmed = barcode.trim();
  const validation = trimmed ? validateBarcode(trimmed) : null;

  const saveAndClose = (rawCode: string) => {
    const cleanInput = rawCode.trim();
    const finalCode = cleanInput
      ? validateBarcode(cleanInput).cleaned || cleanInput
      : '';

    const { barcode: savedBarcode, updatedAt } = updateProductBarcodeLocalAndCloud(
      product,
      finalCode
    );
    clearProductSearchCache();

    const settings = getStoredSettings();
    if (finalCode && settings.enableSound) {
      playScannerBeep();
    }

    onSuccess?.({
      ...product,
      barcode: savedBarcode,
      updatedAt,
    });
    onClose();
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    saveAndClose(barcode);
  };

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/70 backdrop-blur-xs animate-in fade-in duration-150"
        onClick={onClose}
      >
        <div
          className="relative w-full max-w-[420px] bg-[#edf2f7] dark:bg-[#0c1527] rounded-3xl shadow-2xl border border-slate-200/80 dark:border-[#1e2f54] p-4 sm:p-5 overflow-hidden transition-all"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Barcode className="w-4 h-4 text-[#60a5fa] dark:text-[#93C5FD] stroke-[2.5]" />
              <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white">
                Código de Barras (EAN)
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="text-xs font-semibold text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 transition-colors cursor-pointer"
            >
              Fechar
            </button>
          </div>

          {/* Product Summary */}
          <div className="mt-3 bg-white dark:bg-[#111e38] rounded-2xl px-3.5 py-2.5 border border-slate-200/70 dark:border-[#1e2f54] shadow-2xs">
            <div className="flex items-center gap-2">
              <span className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white truncate flex-1">
                {product.name}
              </span>
              <span className="px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-[#152342] text-slate-600 dark:text-slate-300 font-mono text-[10px] font-bold border border-slate-200/80 dark:border-[#1e3056] shrink-0">
                {formatProductCode(product.code)}
              </span>
            </div>
            <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 mt-1">
              Atual: {product.barcode || 'Não cadastrado'}
            </div>
          </div>

          {/* Form */}
          <form onSubmit={handleSubmit} className="mt-3 space-y-3">
            <div>
              <label className="text-xs font-bold text-slate-800 dark:text-slate-200 block mb-1.5">
                Digite ou escaneie o código
              </label>
              <div className="rounded-2xl border border-slate-200 dark:border-[#1e2f54] bg-white dark:bg-[#111e38] p-1.5 pl-3.5 flex items-center gap-2 shadow-2xs focus-within:border-[#93C5FD]">
                <input
                  ref={inputRef}
                  type="text"
                  value={barcode}
                  onChange={(e) => setBarcode(e.target.value)}
                  onFocus={(e) => e.target.select()}
                  placeholder="7896541364845"
                  className="flex-1 min-w-0 bg-transparent text-sm font-bold font-mono text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none"
                />

                {barcode && (
                  <button
                    type="button"
                    onClick={() => {
                      setBarcode('');
                      inputRef.current?.focus();
                    }}
                    className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                    title="Limpar"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setScannerOpen(true)}
                  className="px-3 py-1.5 rounded-xl bg-[#ff5500] hover:bg-[#ea4e00] text-white text-xs font-bold flex items-center gap-1.5 shadow-xs transition-colors shrink-0 cursor-pointer active:scale-95"
                  title="Ler código com a câmera"
                >
                  <Barcode className="w-3.5 h-3.5 stroke-[2.5]" />
                  <span>Ler</span>
                </button>
              </div>
              {validation && (
                <p
                  className={`text-[11px] mt-1.5 font-medium ${
                    validation.isValid
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-amber-600 dark:text-amber-400'
                  }`}
                >
                  {validation.isValid
                    ? `Formato válido (${validation.format})`
                    : validation.format !== 'UNKNOWN'
                      ? `Dígito verificador inválido para ${validation.format}`
                      : 'Código personalizado'}
                </p>
              )}
            </div>

            <button
              type="submit"
              className="w-full h-11 sm:h-12 bg-[#93C5FD] hover:bg-[#7cb5fc] text-slate-900 font-bold text-sm rounded-2xl flex items-center justify-center gap-2 shadow-sm active:scale-[0.98] transition-all cursor-pointer"
            >
              <Check className="w-4.5 h-4.5 stroke-[2.8]" />
              <span>Salvar Código</span>
            </button>
          </form>
        </div>
      </div>

      <BarcodeScannerModal
        isOpen={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScan={(code) => {
          setBarcode(code);
          const settings = getStoredSettings();
          if (settings.enableSound) {
            playScannerBeep();
          }
        }}
      />
    </>
  );
};
