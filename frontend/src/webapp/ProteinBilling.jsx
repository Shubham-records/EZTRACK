"use client";
import React, { useState, useEffect } from 'react';
import { api } from '@/lib/api';
import { useToast } from "@/context/ToastContext";
import { generateInvoicePDF } from './utils/generateInvoicePDF';
import { shareViaWhatsApp, renderTemplate, fetchWhatsAppTemplate, fetchBranchDetailsForInvoice } from './utils/whatsappShare';
import { inputStyle, labelStyle, selectStyle } from './utils/formHelpers';

export default function ProteinBilling() {
  const { showToast } = useToast();
  const [loading, setLoading] = useState(false);
  const [proteins, setProteins] = useState([]);
  const [selectedItems, setSelectedItems] = useState([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const [highlightedProduct, setHighlightedProduct] = useState(null);
  const [discount, setDiscount] = useState(0);
  const [formData, setFormData] = useState({
    customerName: '',
    customerPhone: '',
    paymentMode: 'CASH',
    paymentStatus: 'PAID',
    paidAmount: '',
    remarks: ''
  });

  const [termsPoints, setTermsPoints] = useState([]);
  const [gymSettings, setGymSettings] = useState(null);

  useEffect(() => {
    fetchProteins();
    const fetchTermsAndSettings = async () => {
      try {
        const [settingsRes, termsRes] = await Promise.all([
          api.get('/api/settings'),
          api.get('/api/terms?appliesTo=Protein')
        ]);

        if (settingsRes.ok) setGymSettings(settingsRes.data);
        if (termsRes.ok) setTermsPoints(termsRes.data);
      } catch (e) {
        console.error('Failed to fetch settings/terms', e);
      }
    };
    fetchTermsAndSettings();
  }, []);

  const fetchProteins = async () => {
    try {
      const res = await api.get('/api/proteins?page_size=1000');
      if (res.ok) {
        const rawData = res.data;
        if (rawData && Array.isArray(rawData.data)) {
          setProteins(rawData.data);
        } else {
          setProteins(Array.isArray(rawData) ? rawData : []);
        }
      }
    } catch (e) {
      console.error('Failed to fetch proteins', e);
    }
  };

  const handleChange = (e) => {
    const { name, value } = e.target;
    setFormData(prev => ({ ...prev, [name]: value }));
  };

  const getProductPrice = (p) => {
    return p.SellingPrice || parseFloat(p.MRPPrice) || parseFloat(p.LandingPrice) || 0;
  };

  const filteredProteins = proteins.filter(p => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    return (
      (p.ProductName || '').toLowerCase().includes(q) ||
      (p.Brand || '').toLowerCase().includes(q) ||
      (p.Flavour || '').toLowerCase().includes(q) ||
      (p.Weight || '').toLowerCase().includes(q)
    );
  });

  const addItem = (protein) => {
    const existing = selectedItems.find(i => i.id === protein.id);
    if (existing) {
      setSelectedItems(prev => prev.map(i => i.id === protein.id ? { ...i, quantity: i.quantity + 1 } : i));
    } else {
      setSelectedItems(prev => [...prev, {
        id: protein.id,
        productName: protein.ProductName || '',
        brand: protein.Brand || '',
        flavour: protein.Flavour || '',
        weight: protein.Weight || '',
        mrp: parseFloat(protein.MRPPrice) || 0,
        price: getProductPrice(protein),
        quantity: 1
      }]);
    }
    setSearchQuery('');
    setIsDropdownOpen(false);
    setHighlightedProduct(protein);
  };

  const removeItem = (id) => {
    setSelectedItems(prev => prev.filter(i => i.id !== id));
    if (highlightedProduct && highlightedProduct.id === id) {
      setHighlightedProduct(null);
    }
  };

  const updateQuantity = (id, qty) => {
    if (qty < 1) return removeItem(id);
    setSelectedItems(prev => prev.map(i => i.id === id ? { ...i, quantity: qty } : i));
  };

  const subtotal = selectedItems.reduce((sum, item) => sum + (item.price * item.quantity), 0);
  const totalItems = selectedItems.reduce((sum, item) => sum + item.quantity, 0);
  const total = Math.max(0, subtotal - (parseFloat(discount) || 0));

  useEffect(() => {
    if (formData.paymentStatus === 'PAID') {
      setFormData(prev => ({ ...prev, paidAmount: total }));
    } else if (formData.paymentStatus === 'UNPAID') {
      setFormData(prev => ({ ...prev, paidAmount: 0 }));
    }
  }, [formData.paymentStatus, total]);

  const pendingBalance = total - (parseFloat(formData.paidAmount) || 0);

  const submitProteinBill = async (e) => {
    if (e) e.preventDefault();
    if (selectedItems.length === 0) {
      showToast('Please add at least one product', 'error');
      return null;
    }
    setLoading(true);
    try {
      const paidAmt = parseFloat(formData.paidAmount) || 0;
      let status = 'PENDING';
      if (paidAmt >= total) status = 'PAID';
      else if (paidAmt > 0) status = 'PARTIAL';

      const invoiceData = {
        customerName: formData.customerName,
        customerWhatsapp: formData.customerWhatsapp,
        customerPhone: formData.customerWhatsapp,
        invoiceType: 'Protein',
        items: selectedItems.map(i => ({
          description: `${i.brand} - ${i.productName}${i.flavour ? ' (' + i.flavour + ')' : ''}${i.weight ? ' - ' + (/^\d+(\.\d+)?$/.test(i.weight) ? `${i.weight} kg` : i.weight) : ''}`,
          proteinStockId: i.id,
          quantity: i.quantity,
          rate: i.price,
          amount: i.price * i.quantity
        })),
        tax: 0,
        discount: parseFloat(discount) || 0,
        status: status,
        paymentMode: formData.paymentMode,
        paidAmount: paidAmt,
        termsAndConditions: termsPoints
      };

      const res = await api.post('/api/invoices', invoiceData);

      const resData = res.data;

      if (res.ok) {
        for (const item of selectedItems) {
          await api.post(`/api/proteins/${item.id}/adjust-stock`, {
            adjustment: -item.quantity,
            reason: 'Sale'
          });
        }

        return resData;
      } else {
        throw new Error(api.extractErrorMessage(resData, 'Failed to create invoice'));
      }
    } catch (error) {
      showToast(error.message, 'error');
      return null;
    } finally {
      setLoading(false);
    }
  };

  const buildProteinInvoiceData = (responseData) => ({
    ...formData,
    ...responseData,
    customerName: formData.customerName,
    customerWhatsapp: formData.customerWhatsapp,
    invoiceDate: new Date().toISOString(),
    total: total,
    paidAmount: formData.paidAmount,
    billType: 'Protein',
    paymentMode: formData.paymentMode || 'CASH',
    status: responseData.status || 'PAID',
  });

  const handleSubmit = async (e) => {
    e.preventDefault();
    const inv = await submitProteinBill(e);
    if (inv) {
      try {
        const branchDetails = await fetchBranchDetailsForInvoice();
        const invoicePayload = buildProteinInvoiceData(inv);
        const doc = generateInvoicePDF(invoicePayload, branchDetails, gymSettings, termsPoints);
        const pdfBlob = doc.output('blob');
        const url = URL.createObjectURL(pdfBlob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `Invoice_${formData.customerName}_${new Date().toLocaleDateString().replace(/\//g, '-')}.pdf`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(url), 100);
      } catch (pdfErr) {
        console.error('PDF generation failed', pdfErr);
      }

      showToast('Protein sale recorded!', 'success');
      setSelectedItems([]);
      setHighlightedProduct(null);
      setDiscount(0);
      setFormData({ customerName: '', customerWhatsapp: '', paymentMode: 'CASH', paymentStatus: 'PAID', paidAmount: '', remarks: '' });
      if (inv.id) sessionStorage.setItem('highlightInvoiceId', inv.id);
      setTimeout(() => { window.location.href = '/webapp?page=Invoices'; }, 1500);
    }
  };

  const handleSaveAndShare = async (e) => {
    e.preventDefault();
    const invoiceData = await submitProteinBill(e);

    if (invoiceData) {
      try {
        const branchDetails = await fetchBranchDetailsForInvoice();
        const invoicePayload = buildProteinInvoiceData(invoiceData);
        const doc = generateInvoicePDF(invoicePayload, branchDetails, gymSettings, termsPoints);
        const pdfBlob = doc.output('blob');

        if (formData.customerWhatsapp) {
          const template = await fetchWhatsAppTemplate('Protein');
          const renderedMsg = renderTemplate(template, {
            ...invoicePayload,
            gymName: branchDetails.gymName || localStorage.getItem('eztracker_jwt_gymName_control_token') || '',
          });
          await shareViaWhatsApp(formData.customerWhatsapp, pdfBlob, invoicePayload, renderedMsg);
        }

        setSelectedItems([]);
        setHighlightedProduct(null);
        setDiscount(0);
        setFormData({ customerName: '', customerWhatsapp: '', paymentMode: 'CASH', paymentStatus: 'PAID', paidAmount: '', remarks: '' });
        if (invoiceData.id) sessionStorage.setItem('highlightInvoiceId', invoiceData.id);
        setTimeout(() => { window.location.href = '/webapp?page=Invoices'; }, 2000);
      } catch (err) {
        console.error(err);
        showToast('Failed to generate PDF for sharing', 'error');
      }
    }
  };

  const specProduct = highlightedProduct ? proteins.find(p => p.id === highlightedProduct.id) || highlightedProduct : null;

  return (
    <div className="relative bg-surface-light dark:bg-surface-dark p-8 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm mx-auto">
      {loading && (
        <div className="absolute inset-0 bg-white/60 dark:bg-zinc-950/60 backdrop-blur-sm z-[999] flex flex-col items-center justify-center rounded-xl">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary mb-3"></div>
          <span className="text-sm font-semibold text-zinc-700 dark:text-zinc-300">Processing sale...</span>
        </div>
      )}
      <form autoComplete="off" onSubmit={handleSubmit} className="space-y-6">
        <div className="border-b border-zinc-100 dark:border-zinc-800 pb-4 mb-6">
          <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">Protein Billing</h1>
          <p className="text-sm text-zinc-500 mt-1">Sell protein supplements and products</p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
          {/* LEFT COLUMN */}
          <div className="lg:col-span-3 space-y-4">
            <div className="relative">
              <div className="grid grid-cols-1 md:grid-cols-2 mb-6 gap-6">
                <div>
                  <label className={labelStyle}>Customer Name <span className="text-rose-500">*</span></label>
                  <input type="text" name="customerName" value={formData.customerName} onChange={handleChange} placeholder="Customer name" className={inputStyle} required pattern="^[A-Za-z\s]{2,50}$" title="Name must contain between 2 and 50 letters" maxLength="50" />
                </div>
                <div>
                  <label className={labelStyle}>WhatsApp Number</label>
                  <input type="tel" name="customerWhatsapp" value={formData.customerWhatsapp || ''} onChange={handleChange} placeholder="WhatsApp number" className={inputStyle} pattern="[0-9]{10}" title="WhatsApp must be exactly 10 digits" maxLength="10" />
                </div>
              </div>
              <label className={labelStyle}>Search & Select Product</label>
              <div className="relative">
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => { setSearchQuery(e.target.value); setIsDropdownOpen(true); }}
                  onFocus={() => setIsDropdownOpen(true)}
                  maxLength="100"
                  placeholder="🔍 Search by product name, brand, flavour, weight..."
                  className={inputStyle}
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => { setSearchQuery(''); setIsDropdownOpen(false); }}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600 text-sm"
                  >
                    ✕
                  </button>
                )}
              </div>

              {isDropdownOpen && (
                <div className="absolute z-20 w-full mt-1 bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-xl shadow-xl max-h-64 overflow-y-auto stitch-scrollbar">
                  {filteredProteins.length === 0 ? (
                    <div className="p-4 text-center text-zinc-400 text-sm">No products found</div>
                  ) : (
                    filteredProteins.map(p => {
                      const inCart = selectedItems.find(i => i.id === p.id);
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => addItem(p)}
                          className="w-full p-3 text-left hover:bg-zinc-50 dark:hover:bg-zinc-700/50 border-b border-zinc-100 dark:border-zinc-700 last:border-b-0 flex items-center justify-between gap-3 transition-colors"
                        >
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-sm text-zinc-900 dark:text-white truncate">{p.ProductName}</span>
                              {inCart && (
                                <span className="flex-shrink-0 text-[10px] font-bold text-primary bg-primary/10 px-1.5 py-0.5 rounded">×{inCart.quantity}</span>
                              )}
                            </div>
                            <div className="flex items-center gap-2 mt-0.5">
                              <span className="text-xs text-zinc-500">{p.Brand}</span>
                              {p.Flavour && <span className="text-xs text-zinc-400">• {p.Flavour}</span>}
                              {p.Weight && <span className="text-xs text-zinc-400">• {/^\d+(\.\d+)?$/.test(p.Weight) ? `${p.Weight} kg` : p.Weight}</span>}
                            </div>
                          </div>
                          <div className="text-right flex-shrink-0">
                            <p className="text-sm font-bold text-primary">₹{getProductPrice(p).toLocaleString()}</p>
                            {p.MRPPrice && parseFloat(p.MRPPrice) > getProductPrice(p) && (
                              <p className="text-[10px] text-zinc-400 line-through">MRP ₹{parseFloat(p.MRPPrice).toLocaleString()}</p>
                            )}
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            {isDropdownOpen && (
              <div className="fixed inset-0 z-10" onClick={() => setIsDropdownOpen(false)} />
            )}

            {selectedItems.length > 0 && (
              <div className="bg-zinc-50 dark:bg-zinc-800/50 rounded-xl p-4 border border-zinc-200 dark:border-zinc-700">
                <div className="flex items-center justify-between mb-3">
                  <h3 className="font-bold text-zinc-900 dark:text-white text-sm uppercase tracking-wider">Cart ({totalItems} items)</h3>
                  <button type="button" onClick={() => { setSelectedItems([]); setHighlightedProduct(null); }} className="text-xs text-rose-500 hover:text-rose-600 font-medium transition-colors">Clear All</button>
                </div>

                <div className="space-y-2">
                  {selectedItems.map(item => (
                    <div
                      key={item.id}
                      className={`bg-white dark:bg-zinc-700/50 p-3 rounded-lg border transition-all cursor-pointer ${highlightedProduct?.id === item.id ? 'border-primary ring-1 ring-primary/30' : 'border-zinc-200 dark:border-zinc-600 hover:border-zinc-300 dark:hover:border-zinc-500'}`}
                      onClick={() => setHighlightedProduct(proteins.find(p => p.id === item.id) || item)}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-semibold text-zinc-900 dark:text-white truncate">{item.productName}</p>
                          <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                            <span className="text-xs text-zinc-500 bg-zinc-100 dark:bg-zinc-600/50 px-1.5 py-0.5 rounded">{item.brand}</span>
                            {item.flavour && <span className="text-xs text-zinc-500 bg-zinc-100 dark:bg-zinc-600/50 px-1.5 py-0.5 rounded">{item.flavour}</span>}
                            {item.weight && <span className="text-xs text-zinc-500 bg-zinc-100 dark:bg-zinc-600/50 px-1.5 py-0.5 rounded">{/^\d+(\.\d+)?$/.test(item.weight) ? `${item.weight} kg` : item.weight}</span>}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 flex-shrink-0">
                          <button type="button" onClick={(e) => { e.stopPropagation(); updateQuantity(item.id, item.quantity - 1); }}
                            className="w-7 h-7 flex items-center justify-center bg-zinc-100 dark:bg-zinc-600 rounded-lg text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-500 transition-colors font-bold text-sm">−</button>
                          <span className="w-8 text-center font-bold text-sm text-zinc-900 dark:text-white">{item.quantity}</span>
                          <button type="button" onClick={(e) => { e.stopPropagation(); updateQuantity(item.id, item.quantity + 1); }}
                            className="w-7 h-7 flex items-center justify-center bg-zinc-100 dark:bg-zinc-600 rounded-lg text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-500 transition-colors font-bold text-sm">+</button>
                          <span className="w-20 text-right font-bold text-primary text-sm">₹{(item.price * item.quantity).toLocaleString()}</span>
                          <button type="button" onClick={(e) => { e.stopPropagation(); removeItem(item.id); }}
                            className="w-7 h-7 flex items-center justify-center text-rose-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-900/20 rounded-lg transition-colors text-xs">✕</button>
                        </div>
                      </div>
                      <div className="flex items-center justify-between mt-1.5 text-xs text-zinc-400">
                        <span>₹{item.price.toLocaleString()} × {item.quantity}</span>
                        {item.mrp > item.price && <span className="line-through">MRP ₹{item.mrp.toLocaleString()}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* RIGHT COLUMN */}
          <div className="lg:col-span-2 space-y-4">
            {specProduct ? (
              <div className="bg-gradient-to-br from-zinc-50 to-white dark:from-zinc-800 dark:to-zinc-800/50 rounded-xl p-5 border border-zinc-200 dark:border-zinc-700">
                <h3 className="text-xs font-bold text-zinc-500 uppercase tracking-wider mb-3">Product Details</h3>
                {specProduct.imageUrl && (
                  <div className="mb-3 flex justify-center">
                    <img
                      src={specProduct.imageUrl}
                      alt={specProduct.ProductName}
                      className="w-[114px] h-[146px] rounded-xl object-cover border border-zinc-200 dark:border-zinc-700 shadow-sm"
                    />
                  </div>
                )}
                <div className="space-y-2.5">
                  {[
                    { label: 'Product', value: specProduct.ProductName },
                    { label: 'Brand', value: specProduct.Brand },
                    { label: 'Flavour', value: specProduct.Flavour || '—' },
                    { label: 'Weight', value: specProduct.Weight ? (/^\d+(\.\d+)?$/.test(specProduct.Weight) ? `${specProduct.Weight} kg` : specProduct.Weight) : '—' },
                    { label: 'MRP', value: specProduct.MRPPrice ? `₹${parseFloat(specProduct.MRPPrice).toLocaleString()}` : '—' },
                    { label: 'Selling Price', value: `₹${getProductPrice(specProduct).toLocaleString()}`, highlight: true },
                  ].map((row, i) => (
                    <div key={i} className="flex justify-between items-center py-1 border-b border-zinc-100 dark:border-zinc-700/50 last:border-b-0">
                      <span className="text-xs text-zinc-500 font-medium">{row.label}</span>
                      <span className={`text-sm font-semibold ${row.highlight ? 'text-primary' : 'text-zinc-900 dark:text-white'}`}>{row.value}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="bg-zinc-50 dark:bg-zinc-800/50 rounded-xl p-6 border border-dashed border-zinc-300 dark:border-zinc-600 text-center">
                <p className="text-zinc-400 text-sm">Select a product to view details</p>
              </div>
            )}

            <div className="bg-zinc-50 dark:bg-zinc-900 rounded-xl p-5 space-y-3 border border-zinc-200 dark:border-zinc-700">
              <h3 className="text-xs font-bold text-zinc-500 uppercase tracking-wider mb-3 border-b border-zinc-200 dark:border-zinc-700 pb-2">Bill Summary</h3>

              {selectedItems.map(item => (
                <div key={item.id} className="flex justify-between items-center text-sm">
                  <span className="text-zinc-600 dark:text-zinc-400 truncate max-w-[60%]">{item.productName} × {item.quantity}</span>
                  <span className="font-medium text-zinc-900 dark:text-white">₹{(item.price * item.quantity).toLocaleString()}</span>
                </div>
              ))}

              {selectedItems.length === 0 && (
                <p className="text-center text-zinc-400 text-sm py-2">No items added</p>
              )}

              <div className="border-t border-zinc-200 dark:border-zinc-700 pt-2 space-y-2">
                <div className="flex justify-between items-center text-sm">
                  <span className="text-zinc-600 dark:text-zinc-400">Subtotal</span>
                  <span className="font-medium text-zinc-900 dark:text-white">₹{subtotal.toLocaleString()}</span>
                </div>

                <div className="flex justify-between items-center text-sm">
                  <span className="text-zinc-600 dark:text-zinc-400 flex items-center gap-2">
                    Discount
                    <span className="text-zinc-400 text-[10px]">Editable</span>
                  </span>
                  <input
                    type="number"
                    value={discount}
                    onChange={(e) => setDiscount(e.target.value)}
                    className="w-24 text-right bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1 text-sm focus:ring-1 focus:ring-primary outline-none"
                    min="0"
                    max="99999999"
                    placeholder="0" onWheel={(e) => e.target.blur()} />
                </div>
              </div>

              <div className="border-t border-zinc-200 dark:border-zinc-700 pt-3">
                <div className="flex justify-between items-center">
                  <span className="font-bold text-zinc-900 dark:text-white">Total Payable</span>
                  <span className="font-bold text-xl text-primary">₹{total.toLocaleString()}</span>
                </div>
              </div>

              <div className="border-t border-zinc-200 dark:border-zinc-700 pt-3 space-y-3">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">Payment Status</label>
                    <select name="paymentStatus" value={formData.paymentStatus} onChange={handleChange} className={selectStyle}>
                      <option value="PAID">Paid</option>
                      <option value="PARTIAL">Partial</option>
                      <option value="UNPAID">Unpaid</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">Paid Amount</label>
                    <input
                      type="number"
                      name="paidAmount"
                      value={formData.paidAmount === '' ? '' : formData.paidAmount}
                      onChange={handleChange}
                      className={inputStyle}
                      min="0"
                      max={total || 99999999}
                      placeholder="0"
                      disabled={formData.paymentStatus === 'PAID' || formData.paymentStatus === 'UNPAID'} onWheel={(e) => e.target.blur()} />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">Payment Mode</label>
                    <select name="paymentMode" value={formData.paymentMode} onChange={handleChange} className={selectStyle}>
                      <option value="CASH">Cash</option>
                      <option value="UPI">UPI</option>
                      <option value="CARD">Card</option>
                      <option value="BANK">Bank Transfer</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">Remarks</label>
                    <input type="text" name="remarks" value={formData.remarks} onChange={handleChange} placeholder="Optional" className={inputStyle} maxLength="200" />
                  </div>
                </div>

                {pendingBalance > 0 && formData.paymentStatus !== 'PAID' && (
                  <div className="flex justify-between items-center bg-rose-50 dark:bg-rose-900/20 rounded-lg px-3 py-2 border border-rose-200 dark:border-rose-800">
                    <span className="text-sm font-medium text-rose-600 dark:text-rose-400">Pending Balance</span>
                    <span className="font-bold text-rose-600 dark:text-rose-400">₹{pendingBalance.toLocaleString()}</span>
                  </div>
                )}

                {formData.paymentStatus === 'PAID' && total > 0 && (
                  <div className="flex justify-between items-center bg-emerald-50 dark:bg-emerald-900/20 rounded-lg px-3 py-2 border border-emerald-200 dark:border-emerald-800">
                    <span className="text-sm font-medium text-emerald-600 dark:text-emerald-400">✓ Fully Paid</span>
                    <span className="font-bold text-emerald-600 dark:text-emerald-400">₹{total.toLocaleString()}</span>
                  </div>
                )}
              </div>
            </div>

            {termsPoints.length > 0 && (
              <div className="bg-zinc-50 dark:bg-zinc-800/80 p-5 rounded-xl border border-zinc-200 dark:border-zinc-700 mt-6">
                <h3 className="text-sm font-bold text-zinc-900 dark:text-white mb-3">Terms & Conditions</h3>
                <div className="space-y-2 mb-4">
                  {termsPoints.map((term) => (
                    <div key={term.id} className="flex gap-2 text-sm text-zinc-600 dark:text-zinc-400">
                      <span className="whitespace-pre-wrap">{term.text}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="flex gap-3 mt-4">
          <button type="button" onClick={handleSubmit} disabled={loading || selectedItems.length === 0} className="flex-1 bg-zinc-800 dark:bg-zinc-700 hover:bg-zinc-900 dark:hover:bg-zinc-600 text-white font-bold py-4 rounded-xl shadow-lg transition-all transform hover:-translate-y-0.5 disabled:opacity-50">
            {loading ? 'Processing...' : formData.paymentStatus === 'PAID' ? `Complete Sale (₹${total.toLocaleString()})` : formData.paymentStatus === 'PARTIAL' ? `Complete Sale — Paying ₹${(parseFloat(formData.paidAmount) || 0).toLocaleString()} of ₹${total.toLocaleString()}` : `Record Sale (₹${total.toLocaleString()} — Unpaid)`}
          </button>
          <button type="button" onClick={handleSaveAndShare} disabled={loading || selectedItems.length === 0} className="flex-[2] bg-primary hover:bg-teal-700 text-white font-bold py-4 rounded-xl shadow-lg shadow-primary/20 transition-all transform hover:-translate-y-0.5 flex items-center justify-center gap-2 disabled:opacity-50">
            <span className="text-lg">💬</span> Save & Share via WhatsApp
          </button>
        </div>
      </form>
    </div>
  );
}
