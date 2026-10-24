"use client";
import React from 'react';
import Link from 'next/link';
import { X, LogIn, UserPlus, LayoutDashboard, Home, Info, Play, Sliders, Layers, Cpu, DollarSign } from 'lucide-react';

export default function MobileMenu({ isOpen, onClose, isLoggedIn, type = 'main' }) {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[100] bg-[#07080a]/95 backdrop-blur-2xl flex flex-col animate-in fade-in slide-in-from-right-12 duration-300">
      {/* Align with Main Header */}
      <div className="max-w-7xl mx-auto w-full h-20 px-6 flex items-center justify-between border-b border-white/10">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-[#00f2ad] flex items-center justify-center text-black shadow-md">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
              <path d="M13 2L3 14H12L11 22L21 10H12L13 2Z" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </div>
          <div>
            <span className="font-extrabold text-xl tracking-tight text-white">EZTRACK</span>
            <span className="ml-1.5 text-[10px] font-mono text-[#00f2ad]">OS</span>
          </div>
        </div>
        <button 
          onClick={onClose} 
          className="p-2 text-zinc-400 hover:text-white bg-white/5 rounded-full outline-none transition-colors border border-white/10"
          aria-label="Close menu"
        >
          <X size={22} />
        </button>
      </div>

      <nav className="flex flex-col gap-4 p-8 overflow-y-auto">
        {type === 'main' ? (
          <>
            <a 
              href="#simulator" 
              className="text-lg font-bold text-zinc-300 hover:text-white transition-colors flex items-center gap-3 py-2" 
              onClick={onClose}
            >
              <Play size={18} className="text-[#00f2ad]" /> Interactive Live View
            </a>
            <a 
              href="#matrix" 
              className="text-lg font-bold text-zinc-300 hover:text-white transition-colors flex items-center gap-3 py-2" 
              onClick={onClose}
            >
              <Layers size={18} className="text-[#00f2ad]" /> Operating Matrix
            </a>
            <a 
              href="#hardware" 
              className="text-lg font-bold text-zinc-300 hover:text-white transition-colors flex items-center gap-3 py-2" 
              onClick={onClose}
            >
              <Cpu size={18} className="text-[#00f2ad]" /> Hardware & POS Sync
            </a>
            <a 
              href="#calculator" 
              className="text-lg font-bold text-zinc-300 hover:text-white transition-colors flex items-center gap-3 py-2" 
              onClick={onClose}
            >
              <Sliders size={18} className="text-[#00f2ad]" /> ROI Calculator
            </a>
            <a 
              href="#pricing" 
              className="text-lg font-bold text-zinc-300 hover:text-white transition-colors flex items-center gap-3 py-2" 
              onClick={onClose}
            >
              <DollarSign size={18} className="text-[#00f2ad]" /> Pricing
            </a>
          </>
        ) : (
          <>
            <Link href="/" className="text-xl font-bold text-zinc-300 hover:text-white transition-colors flex items-center gap-4 py-2" onClick={onClose}>
              <Home size={22} className="text-[#00f2ad]" /> Home
            </Link>
            <Link href="/about" className="text-xl font-bold text-zinc-300 hover:text-white transition-colors flex items-center gap-4 py-2" onClick={onClose}>
              <Info size={22} className="text-[#00f2ad]" /> About
            </Link>
          </>
        )}

        <div className="h-px bg-white/10 my-2" />

        {isLoggedIn ? (
          <Link 
            href="/webapp" 
            className="text-xl font-bold text-[#00f2ad] hover:text-[#25fabc] transition-colors flex items-center gap-4 py-2" 
            onClick={onClose}
          >
            <LayoutDashboard size={22} /> Go to Webapp
          </Link>
        ) : (
          <>
            <Link 
              href="/login" 
              className="text-xl font-bold text-zinc-300 hover:text-white transition-colors flex items-center gap-4 py-2" 
              onClick={onClose}
            >
              <LogIn size={22} className="text-[#00f2ad]" /> Log In
            </Link>
            <Link 
              href="/Signup" 
              className="mt-6 px-8 py-3.5 bg-[#00f2ad] text-black text-center font-extrabold rounded-full hover:bg-[#25fabc] transition-all shadow-lg flex items-center justify-center gap-2" 
              onClick={onClose}
            >
              <UserPlus size={18} /> Get Started Free
            </Link>
          </>
        )}
      </nav>

      <div className="mt-auto p-6 text-center border-t border-white/5">
        <p className="text-zinc-500 text-xs font-mono">© 2026 EZTRACK Inc. Engineered for Elite Fitness Clubs.</p>
      </div>
    </div>
  );
}

