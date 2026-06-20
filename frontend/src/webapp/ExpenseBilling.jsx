"use client";
import React, { useState, useEffect } from 'react';
import { format } from 'date-fns';
import { api } from '@/lib/api';
import { useToast } from "@/context/ToastContext";
import { inputStyle, labelStyle, selectStyle } from './utils/formHelpers';

const categories = ['Rent', 'Electricity', 'Salaries', 'Maintenance', 'Supplies', 'Marketing', 'Equipment', 'Insurance', 'Utilities', 'Other'];

export default function ExpenseBilling() {
  const { showToast } = useToast();
  const [loading, setLoading] = useState(false);
  const [expenses, setExpenses] = useState([]);
  const [formData, setFormData] = useState({
    category: '',
    amount: '',
    date: format(new Date(), 'yyyy-MM-dd'),
    paymentMode: 'cash',
    reference: '',
    notes: ''
  });

  useEffect(() => {
    fetchExpenses();
  }, []);

  const fetchExpenses = async () => {
    try {
      const res = await api.get('/api/expenses');
      if (res.ok) {
        const rawData = res.data;
        const list = Array.isArray(rawData) ? rawData : (rawData && Array.isArray(rawData.data) ? rawData.data : []);
        setExpenses(list.slice(0, 10));
      }
    } catch (e) {
      console.error('Failed to fetch expenses', e);
    }
  };

  const handleChange = (e) => {
    const { name, value } = e.target;
    setFormData(prev => ({ ...prev, [name]: value }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLoading(true);
    try {
      const res = await api.post('/api/expenses', {
        ...formData,
        amount: parseFloat(formData.amount)
      });

      if (res.ok) {
        showToast('Expense recorded!', 'success');
        setFormData({ category: '', amount: '', date: format(new Date(), 'yyyy-MM-dd'), paymentMode: 'cash', reference: '', notes: '' });
        fetchExpenses();
      } else {
        throw new Error(api.extractErrorMessage(res.data, 'Failed to record expense'));
      }
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="relative bg-surface-light dark:bg-surface-dark p-8 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm mx-auto">
      {loading && (
        <div className="absolute inset-0 bg-white/60 dark:bg-zinc-950/60 backdrop-blur-sm z-[999] flex flex-col items-center justify-center rounded-xl">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary mb-3"></div>
          <span className="text-sm font-semibold text-zinc-700 dark:text-zinc-300">Recording expense...</span>
        </div>
      )}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
        {/* Form */}
        <form autoComplete="off" onSubmit={handleSubmit} className="space-y-6">
          <div className="border-b border-zinc-100 dark:border-zinc-800 pb-4 mb-4">
            <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">Record Expense</h1>
            <p className="text-sm text-zinc-500 mt-1">Track gym operational expenses</p>
          </div>

          <div>
            <label className={labelStyle}>Category <span className="text-rose-500">*</span></label>
            <select name="category" value={formData.category} onChange={handleChange} className={selectStyle} required>
              <option value="" disabled>Select category</option>
              {categories.map(cat => (
                <option key={cat} value={cat}>{cat}</option>
              ))}
            </select>
          </div>

          <div>
            <label className={labelStyle}>Amount (₹) <span className="text-rose-500">*</span></label>
            <input type="number" name="amount" value={formData.amount} onChange={handleChange} placeholder="Enter amount" className={inputStyle} required min="1" max="99999999" title="Amount must be greater than 0" onWheel={(e) => e.target.blur()} />
          </div>

          <div>
            <label className={labelStyle}>Date <span className="text-rose-500">*</span></label>
            <input type="date" name="date" value={formData.date} onChange={handleChange} className={inputStyle} required />
          </div>

          <div>
            <label className={labelStyle}>Payment Mode</label>
            <select name="paymentMode" value={formData.paymentMode} onChange={handleChange} className={selectStyle}>
              <option value="cash">Cash</option>
              <option value="upi">UPI</option>
              <option value="bank">Bank Transfer</option>
              <option value="card">Card</option>
            </select>
          </div>

          <div>
            <label className={labelStyle}>Reference / Invoice No</label>
            <input type="text" name="reference" value={formData.reference} onChange={handleChange} placeholder="Optional reference" className={inputStyle} maxLength="50" />
          </div>

          <div>
            <label className={labelStyle}>Notes</label>
            <textarea name="notes" value={formData.notes} onChange={handleChange} placeholder="Additional notes..." className={inputStyle} rows={2} maxLength="200" />
          </div>

          <button type="submit" disabled={loading} className="w-full bg-rose-500 hover:bg-rose-600 text-white font-bold py-4 rounded-xl shadow-lg shadow-rose-500/20 transition-all transform hover:-translate-y-0.5 disabled:opacity-50">
            {loading ? 'Saving...' : 'Record Expense'}
          </button>
        </form>

        {/* Recent Expenses */}
        <div>
          <h3 className="text-lg font-bold text-zinc-900 dark:text-white mb-4">Recent Expenses</h3>
          <div className="space-y-3 max-h-[500px] overflow-y-auto">
            {expenses.map(exp => (
              <div key={exp.id || exp._id} className="p-4 bg-zinc-50 dark:bg-zinc-800 rounded-lg flex justify-between items-start">
                <div>
                  <p className="font-bold text-zinc-900 dark:text-white">{exp.category}</p>
                  <p className="text-xs text-zinc-500">{exp.date} • {exp.paymentMode}</p>
                  {exp.notes && <p className="text-sm text-zinc-600 dark:text-zinc-400 mt-1">{exp.notes}</p>}
                </div>
                <span className="font-bold text-rose-500">-₹{parseFloat(exp.amount).toLocaleString()}</span>
              </div>
            ))}
            {expenses.length === 0 && (
              <p className="text-center text-zinc-500 py-8">No expenses recorded yet</p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
