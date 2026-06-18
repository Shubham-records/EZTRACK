import React, { useState, useRef } from 'react';
import * as XLSX from 'xlsx';
import { Upload, FileSpreadsheet, X, Download, CheckCircle, Loader2 } from 'lucide-react';
import { useToast } from "@/context/ToastContext";
import ConflictResolution from './ConflictResolution';
import { api } from '@/lib/api';

const CONFIGS = {
  expense: {
    title: 'Expenses',
    endpoint: '/api/expenses/bulk-create',
    bodyKey: 'expenses',
    templateHeaders: ['Date', 'Description', 'Amount', 'Category', 'PaymentMode', 'Notes'],
    templateRow: ['2024-02-14', 'Office Supplies', '500', 'Supplies', 'Cash', 'Pens and Paper'],
    fileName: 'expense_Import_Template.xlsx',
    hasConflictCheck: false,
  },
  invoice: {
    title: 'Invoices',
    endpoint: '/api/invoices/bulk-create',
    bodyKey: 'invoices',
    templateHeaders: ['InvoiceDate', 'CustomerName', 'Total', 'Status', 'PaymentMode', 'DueDate'],
    templateRow: ['2024-02-14', 'John Doe', '1500', 'PAID', 'UPI', '2024-02-20'],
    fileName: 'invoice_Import_Template.xlsx',
    hasConflictCheck: false,
  },
  member: {
    title: 'Members',
    endpoint: '/api/members/bulk-create',
    bodyKey: 'members',
    templateHeaders: [
      'Name', 'MembershipReceiptnumber', 'Gender', 'Age', 'height', 'weight',
      'DateOfJoining', 'DateOfReJoin', 'Billtype', 'Address', 'Mobile', 'Whatsapp',
      'PlanPeriod', 'PlanType', 'AdmissionExpiryDate', 'LastPaymentDate', 'NextDuedate',
      'LastPaymentAmount', 'RenewalReceiptNumber', 'Aadhaar', 'Remark', 'extraDays',
    ],
    templateRow: [
      'John Doe', '1', 'Male', '25', '5.8', '70',
      '2024-01-01', '', 'Admission', '123 Main St', '9876543210', '9876543210',
      'Monthly', 'Strength', '2025-02-01', '2024-01-01', '2024-02-01',
      '1500', '', '123456789012', 'New member', '0',
    ],
    fileName: 'Member_Import_Template.xlsx',
    hasConflictCheck: true,
    duplicateEndpoint: '/api/members/check-duplicates',
    updateEndpoint: '/api/members/bulk-update',
  },
  protein: {
    title: 'Protein Stocks',
    endpoint: '/api/proteins/bulk-create',
    bodyKey: 'stocks',
    templateHeaders: [
      'Year', 'Month', 'Brand', 'ProductName', 'Flavour', 'Weight',
      'Quantity', 'MRPPrice', 'LandingPrice', 'SellingPrice', 'ExpiryDate', 'Remark',
    ],
    templateRow: [
      '2024', 'January', 'Optimum Nutrition', 'Gold Standard Whey', 'Double Rich Chocolate', '2lbs',
      '10', '3500', '3000', '3200', '2025-06-30', 'Stock refill',
    ],
    fileName: 'Protein_Import_Template.xlsx',
    hasConflictCheck: false,
  },
};

export default function ImportDataModal({ isOpen, onClose, onSuccess, dataType = 'expense' }) {
  const { showToast } = useToast();
  const [file, setFile] = useState(null);
  const [isUploading, setIsUploading] = useState(false);
  const [importStats, setImportStats] = useState(null);
  const [conflicts, setConflicts] = useState([]);
  const [cleanRecords, setCleanRecords] = useState([]);
  const fileInputRef = useRef(null);

  const cfg = CONFIGS[dataType] || CONFIGS.expense;

  if (!isOpen) return null;

  const resetState = () => {
    setFile(null);
    setImportStats(null);
    setConflicts([]);
    setCleanRecords([]);
  };

  const handleClose = () => {
    resetState();
    onClose();
  };

  const handleFileChange = (e) => {
    const selectedFile = e.target.files[0];
    if (selectedFile) {
      setFile(selectedFile);
      setImportStats(null);
      setConflicts([]);
      setCleanRecords([]);
    }
  };

  const downloadTemplate = () => {
    const ws = XLSX.utils.aoa_to_sheet([cfg.templateHeaders, cfg.templateRow]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Template');
    XLSX.writeFile(wb, cfg.fileName);
  };


  const bulkCreate = async (records) => {
    if (!records || records.length === 0) return 0;
    const response = await api.post(cfg.endpoint, { [cfg.bodyKey]: records });
    if (!response.ok) {
      throw new Error(`Failed to import ${cfg.title}: ` + (response.data?.detail || response.data?.message || 'Unknown error'));
    }
    return response.data.count !== undefined ? response.data.count : records.length;
  };

  const bulkUpdate = async (members) => {
    if (!members || members.length === 0) return 0;
    const response = await api.post(cfg.updateEndpoint, { members });
    if (!response.ok) {
      throw new Error('Failed to update members: ' + (response.data?.message || 'Unknown error'));
    }
    return response.data.count;
  };

  const finishImport = (count) => {
    setImportStats({ success: count });
    setTimeout(() => {
      onSuccess();
      handleClose();
    }, 2000);
  };

  const processFile = async () => {
    if (!file) return;
    setIsUploading(true);
    try {
      const data = await file.arrayBuffer();
      const workbook = XLSX.read(data);
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const jsonData = XLSX.utils.sheet_to_json(sheet);

      if (jsonData.length === 0) {
        showToast('File is empty', 'error');
        setIsUploading(false);
        return;
      }

      // Sanitize data
      const sanitizedData = jsonData.map((row) => {
        const cleaned = {};
        for (const [key, value] of Object.entries(row)) {
          let val = value;
          if (typeof val === 'string') {
            val = val.trim();
          }
          
          let mappedKey = key;
          if (dataType === 'member' && key === 'AdmissionExpiryDate') {
            mappedKey = 'MembershipExpiryDate';
          }
          
          if (dataType === 'member') {
            if (mappedKey === 'Name') {
              val = String(val).slice(0, 50);
            } else if (mappedKey === 'Mobile' || mappedKey === 'Whatsapp') {
              val = String(val).replace(/\D/g, '').slice(0, 10);
            } else if (mappedKey === 'Aadhaar') {
              val = String(val).replace(/\D/g, '').slice(0, 12);
            } else if (mappedKey === 'Age') {
              const parsed = parseInt(String(val).replace(/\D/g, ''), 10);
              val = isNaN(parsed) ? null : Math.min(parsed, 120);
            } else if (mappedKey === 'Address') {
              val = String(val).slice(0, 150);
            } else if (mappedKey === 'Remark') {
              val = String(val).slice(0, 200);
            } else if (mappedKey === 'height') {
              const parsed = parseFloat(val);
              val = isNaN(parsed) ? null : parsed;
            } else if (mappedKey === 'weight') {
              const parsed = parseFloat(val);
              val = isNaN(parsed) ? null : parsed;
            }
          } else if (dataType === 'protein') {
            if (key === 'Brand') {
              val = String(val).slice(0, 50);
            } else if (key === 'ProductName') {
              val = String(val).slice(0, 60);
            } else if (key === 'Flavour') {
              val = String(val).slice(0, 40);
            } else if (key === 'Weight') {
              val = String(val).slice(0, 15);
            } else if (key === 'Remark') {
              val = String(val).slice(0, 200);
            } else if (['Quantity', 'MRPPrice', 'LandingPrice', 'SellingPrice'].includes(key)) {
              const parsed = parseFloat(val);
              val = isNaN(parsed) ? 0 : parsed;
            }
          } else if (dataType === 'expense') {
            if (key === 'Description') {
              val = String(val).slice(0, 200);
            } else if (key === 'Notes') {
              val = String(val).slice(0, 200);
            } else if (key === 'Category' || key === 'PaymentMode') {
              val = String(val).slice(0, 50);
            } else if (key === 'Amount') {
              const parsed = parseFloat(val);
              val = isNaN(parsed) ? 0 : parsed;
            }
          } else if (dataType === 'invoice') {
            if (key === 'CustomerName') {
              val = String(val).slice(0, 50);
            } else if (key === 'PaymentMode') {
              val = String(val).slice(0, 50);
            } else if (key === 'Total') {
              const parsed = parseFloat(val);
              val = isNaN(parsed) ? 0 : parsed;
            }
          }
          cleaned[mappedKey] = val;
        }
        return cleaned;
      });

      // Validate required fields and formats
      const validRecords = [];
      const validationErrors = [];

      sanitizedData.forEach((row, idx) => {
        const rowNum = idx + 2; // header is row 1
        const errors = [];

        if (dataType === 'member') {
          if (!row.Name || !String(row.Name).trim()) {
            errors.push(`Row ${rowNum}: Name is required.`);
          }
          if (row.Mobile && !/^\d{10}$/.test(row.Mobile)) {
            errors.push(`Row ${rowNum}: Mobile must be exactly 10 digits.`);
          }
          if (row.Whatsapp && !/^\d{10}$/.test(row.Whatsapp)) {
            errors.push(`Row ${rowNum}: Whatsapp must be exactly 10 digits.`);
          }
          if (row.Aadhaar && !/^\d{12}$/.test(row.Aadhaar)) {
            errors.push(`Row ${rowNum}: Aadhaar must be exactly 12 digits.`);
          }
          if (!row.DateOfJoining) {
            errors.push(`Row ${rowNum}: DateOfJoining is required.`);
          }
        } else if (dataType === 'protein') {
          if (!row.Brand) errors.push(`Row ${rowNum}: Brand is required.`);
          if (!row.ProductName) errors.push(`Row ${rowNum}: Product Name is required.`);
          if (!row.Flavour) errors.push(`Row ${rowNum}: Flavour is required.`);
          if (!row.Weight) errors.push(`Row ${rowNum}: Weight is required.`);
          if (!row.ExpiryDate) errors.push(`Row ${rowNum}: Expiry Date is required.`);
          if (row.Quantity === undefined || row.Quantity === null || row.Quantity < 1) {
            errors.push(`Row ${rowNum}: Quantity must be at least 1.`);
          }
        } else if (dataType === 'expense') {
          if (!row.Date) errors.push(`Row ${rowNum}: Date is required.`);
          if (!row.Description) errors.push(`Row ${rowNum}: Description is required.`);
          if (row.Amount === undefined || row.Amount === null) errors.push(`Row ${rowNum}: Amount is required.`);
        } else if (dataType === 'invoice') {
          if (!row.InvoiceDate) errors.push(`Row ${rowNum}: Invoice Date is required.`);
          if (!row.CustomerName) errors.push(`Row ${rowNum}: Customer Name is required.`);
          if (row.Total === undefined || row.Total === null) errors.push(`Row ${rowNum}: Total amount is required.`);
        }

        if (errors.length > 0) {
          validationErrors.push(...errors);
        } else {
          validRecords.push(row);
        }
      });

      if (validationErrors.length > 0) {
        showToast(`Validation warnings:\n${validationErrors.slice(0, 3).join('\n')}${validationErrors.length > 3 ? `\n...and ${validationErrors.length - 3} more errors` : ''}`, 'error');
        setIsUploading(false);
        return;
      }

      if (cfg.hasConflictCheck) {
        const checkRes = await api.post(cfg.duplicateEndpoint, { members: validRecords });
        if (!checkRes.ok) throw new Error('Failed to check duplicates');
        const { conflicts: found, clean } = checkRes.data;

        if (found && found.length > 0) {
          setConflicts(found);
          setCleanRecords(clean);
        } else {
          const count = await bulkCreate(clean);
          finishImport(count);
        }
      } else {
        const count = await bulkCreate(validRecords);
        finishImport(count);
      }
    } catch (error) {
      console.error(error);
      showToast('Error processing file: ' + error.message, 'error');
    } finally {
      setIsUploading(false);
    }
  };

  const handleResolution = async ({ toCreate, toUpdate }) => {
    setIsUploading(true);
    try {
      const createList = [...(cleanRecords || []), ...toCreate];
      const [createdCount, updatedCount] = await Promise.all([
        createList.length > 0 ? bulkCreate(createList) : Promise.resolve(0),
        toUpdate.length > 0 ? bulkUpdate(toUpdate) : Promise.resolve(0),
      ]);
      setConflicts([]);
      finishImport(createdCount + updatedCount);
    } catch (e) {
      console.error(e);
      showToast('Error resolving import: ' + e.message, 'error');
    } finally {
      setIsUploading(false);
    }
  };

  const isWide = dataType === 'member';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
      <div className={`w-full ${isWide ? 'max-w-2xl' : 'max-w-lg'} rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh] bg-surface-light dark:bg-surface-dark border border-zinc-200 dark:border-zinc-800`}>

        {/* Header */}
        <div className="px-6 py-4 border-b border-zinc-100 dark:border-zinc-800 flex justify-between items-center flex-shrink-0">
          <h2 className="text-xl font-bold flex items-center gap-2 text-zinc-900 dark:text-white">
            <FileSpreadsheet className="text-primary" />
            Import {cfg.title}
          </h2>
          <button onClick={handleClose} className="p-2 rounded-full hover:bg-zinc-100 dark:hover:bg-zinc-800/50 transition text-zinc-500 dark:text-zinc-400">
            <X size={20} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto">

          {/* Step 1: Upload */}
          {!importStats && conflicts.length === 0 && (
            <div className="p-6 space-y-6">
              <div
                onClick={() => fileInputRef.current?.click()}
                className={`border-2 border-dashed rounded-xl p-10 flex flex-col items-center justify-center cursor-pointer transition-all ${
                  file
                    ? 'border-primary bg-teal-50 dark:bg-teal-900/10'
                    : 'border-zinc-300 dark:border-zinc-700 hover:border-zinc-400 dark:hover:border-zinc-600 hover:bg-zinc-50 dark:hover:bg-zinc-800/50'
                }`}
              >
                <input
                  type="file"
                  accept=".xlsx, .csv"
                  className="hidden"
                  ref={fileInputRef}
                  onChange={handleFileChange}
                />
                {file ? (
                  <>
                    <FileSpreadsheet size={48} className="text-primary mb-4" />
                    <p className="text-lg font-medium text-zinc-900 dark:text-white">{file.name}</p>
                    <p className="text-sm text-zinc-500">{(file.size / 1024).toFixed(2)} KB</p>
                  </>
                ) : (
                  <>
                    <Upload size={48} className="mb-4 text-zinc-400" />
                    <p className="text-lg font-medium text-zinc-900 dark:text-white">Click to upload or drag and drop</p>
                    <p className="text-sm text-zinc-500">Excel (.xlsx) or CSV (.csv)</p>
                  </>
                )}
              </div>

              <div className="flex justify-between items-center">
                <button
                  onClick={downloadTemplate}
                  className="flex items-center gap-2 text-sm font-medium hover:underline text-primary"
                >
                  <Download size={16} /> Download {cfg.title} Template
                </button>
                {file && (
                  <button
                    onClick={processFile}
                    disabled={isUploading}
                    className="px-6 py-2 bg-primary hover:bg-teal-700 text-white rounded-lg font-bold shadow-lg shadow-primary/20 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
                  >
                    {isUploading && <Loader2 className="animate-spin" size={18} />}
                    {isUploading ? 'Processing...' : 'Start Import'}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Step 2: Conflict resolution (members only) */}
          {conflicts.length > 0 && (
            <ConflictResolution
              conflicts={conflicts}
              onResolve={handleResolution}
              onCancel={() => { setConflicts([]); setCleanRecords([]); setFile(null); }}
            />
          )}

          {/* Step 3: Success */}
          {importStats && (
            <div className="p-6 flex flex-col items-center justify-center py-10 text-center">
              <div className="w-16 h-16 bg-teal-100 dark:bg-teal-900/30 text-primary rounded-full flex items-center justify-center mb-4">
                <CheckCircle size={32} />
              </div>
              <h3 className="text-2xl font-bold mb-2 text-zinc-900 dark:text-white">Import Successful!</h3>
              <p className="text-zinc-600 dark:text-zinc-400">
                Successfully imported <span className="font-bold text-primary">{importStats.success}</span> records.
              </p>
            </div>
          )}

        </div>
      </div>
    </div>
  );
}
