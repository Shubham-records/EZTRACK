"use client";
import React from "react";
import Link from "next/link";
import { 
  ShieldCheck, 
  Lock, 
  Cpu, 
  Database, 
  Server, 
  Mail, 
  ArrowLeft, 
  CheckCircle2,
  Clock,
  KeyRound
} from "lucide-react";

export default function PrivacyPolicyPage() {
  return (
    <div className="min-h-screen bg-[#07060d] text-[#f6f7f9] font-inter antialiased selection:bg-[#7b39fc]/40 selection:text-white relative overflow-x-hidden">
      
      {/* Background ambient lighting */}
      <div className="absolute top-0 left-1/2 -translate-x-1/2 w-[700px] h-[400px] bg-[#7b39fc]/10 blur-[140px] pointer-events-none rounded-full" />
      
      {/* Top Header / Navigation */}
      <header className="relative z-20 w-full px-4 sm:px-8 lg:px-12 py-5 border-b border-white/[0.08] bg-[#07060d]/90 backdrop-blur-md">
        <div className="w-full max-w-[1440px] mx-auto flex items-center justify-between">
          
          {/* Logo */}
          <Link href="/" className="flex items-center gap-2.5 group">
            <div className="w-8 h-8 flex items-center justify-center transition-transform group-hover:scale-105">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                <path 
                  d="M1.04356 6.35771L13.6437 0.666504L22.9564 5.87522L20.3564 18.1248L10.7436 23.3335L1.04356 18.1248L1.04356 6.35771Z" 
                  fill="white" 
                />
              </svg>
            </div>
            <span className="font-manrope font-bold text-[20px] text-white tracking-tight">
              EZTRACK
            </span>
          </Link>

          {/* Quick Nav & Action */}
          <div className="flex items-center gap-4">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 text-sm font-manrope text-white/70 hover:text-white transition-colors"
            >
              <ArrowLeft size={16} />
              <span>Back to Home</span>
            </Link>
            <Link
              href="/login"
              className="bg-white hover:bg-white/90 text-black rounded-lg font-cabin font-medium text-xs sm:text-sm px-4 py-2 transition-colors shadow-sm"
            >
              Sign In
            </Link>
          </div>

        </div>
      </header>

      {/* Main Content Area */}
      <main className="w-full max-w-[1100px] mx-auto px-4 sm:px-8 py-16 sm:py-24 relative z-10">
        
        {/* Title Header */}
        <div className="mb-14 border-b border-white/[0.08] pb-10">
          <div className="purple-glass rounded-[8px] px-3.5 py-1.5 inline-flex items-center gap-2 mb-4">
            <ShieldCheck size={14} className="text-[#a78bfa]" />
            <span className="font-cabin font-medium text-xs text-white uppercase tracking-wider">
              DATA GOVERNANCE & PRIVACY
            </span>
          </div>
          
          <h1 className="font-instrument text-4xl sm:text-6xl text-white tracking-tight mb-4">
            Privacy Policy
          </h1>
          
          <div className="flex flex-wrap items-center gap-4 text-xs font-mono text-white/50">
            <span>VERSION 3.2.0</span>
            <span>•</span>
            <span className="flex items-center gap-1.5">
              <Clock size={13} />
              LAST UPDATED: OCTOBER 2026
            </span>
            <span>•</span>
            <span className="text-emerald-400">GDPR & ISO 27001 COMPLIANT</span>
          </div>
        </div>

        {/* Content Body */}
        <div className="space-y-12 text-white/80 font-inter leading-relaxed text-[15px] sm:text-base">

          {/* Section 1 */}
          <section className="space-y-4">
            <h2 className="font-manrope font-bold text-2xl text-white tracking-tight flex items-center gap-2.5">
              <span className="text-[#7b39fc] font-mono text-lg">01.</span>
              Introduction & Scope
            </h2>
            <p>
              At <strong className="text-white">EZTRACK Technologies</strong> (&quot;EZTRACK&quot;, &quot;we&quot;, &quot;us&quot;, or &quot;our&quot;), we provide commercial gym management, access control telemetry, automated WhatsApp transaction notifications, and point-of-sale software to fitness clubs, athletic complexes, and gym franchises worldwide.
            </p>
            <p>
              This Privacy Policy explains how we collect, process, store, and safeguard personal and operational information when gym owners, staff administrators, and gym members interact with our cloud platform, mobile check-in interfaces, and connected turnstile hardware.
            </p>
          </section>

          {/* Section 2 */}
          <section className="space-y-4">
            <h2 className="font-manrope font-bold text-2xl text-white tracking-tight flex items-center gap-2.5">
              <span className="text-[#7b39fc] font-mono text-lg">02.</span>
              Information We Collect
            </h2>
            <p>
              Depending on whether you are a gym administrator or an enrolled facility member, we process the following categories of data:
            </p>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
              <div className="p-5 rounded-xl bg-[#0c0919] border border-white/[0.08] space-y-2">
                <div className="flex items-center gap-2 text-white font-manrope font-semibold text-base">
                  <Database size={18} className="text-[#a78bfa]" />
                  <h4>Facility & Admin Accounts</h4>
                </div>
                <p className="text-xs sm:text-sm text-white/60 leading-normal">
                  Gym legal names, administrative contact emails, phone numbers, unique slug identifiers, staff login credentials, and payment gateway account tokens.
                </p>
              </div>

              <div className="p-5 rounded-xl bg-[#0c0919] border border-white/[0.08] space-y-2">
                <div className="flex items-center gap-2 text-white font-manrope font-semibold text-base">
                  <Cpu size={18} className="text-[#a78bfa]" />
                  <h4>Turnstile & Hardware Telemetry</h4>
                </div>
                <p className="text-xs sm:text-sm text-white/60 leading-normal">
                  Wiegand RFID card badge IDs, turnstile gate entry/exit timestamps, gate controller IP addresses, offline synchronization counters, and pass validation statuses.
                </p>
              </div>

              <div className="p-5 rounded-xl bg-[#0c0919] border border-white/[0.08] space-y-2">
                <div className="flex items-center gap-2 text-white font-manrope font-semibold text-base">
                  <Lock size={18} className="text-[#a78bfa]" />
                  <h4>Biometric Hash Descriptors</h4>
                </div>
                <p className="text-xs sm:text-sm text-white/60 leading-normal">
                  For biometric flap barriers, raw face photos or fingerprint images are <strong>never stored</strong>. Only mathematical, irreversible cryptographic hash templates are held for matching.
                </p>
              </div>

              <div className="p-5 rounded-xl bg-[#0c0919] border border-white/[0.08] space-y-2">
                <div className="flex items-center gap-2 text-white font-manrope font-semibold text-base">
                  <Server size={18} className="text-[#a78bfa]" />
                  <h4>Billing & Member Records</h4>
                </div>
                <p className="text-xs sm:text-sm text-white/60 leading-normal">
                  Member names, emergency contacts, WhatsApp mobile numbers, plan renewal schedules, invoice PDF records, and point-of-sale supplement tab transactions.
                </p>
              </div>
            </div>
          </section>

          {/* Section 3 */}
          <section className="space-y-4">
            <h2 className="font-manrope font-bold text-2xl text-white tracking-tight flex items-center gap-2.5">
              <span className="text-[#7b39fc] font-mono text-lg">03.</span>
              How We Use Collected Information
            </h2>
            <ul className="space-y-2.5 pl-2">
              <li className="flex items-start gap-3">
                <CheckCircle2 size={18} className="text-emerald-400 mt-0.5 shrink-0" />
                <span><strong>Access Control Validation:</strong> Enabling millisecond turnstile unlocks for active members and automatically rejecting delinquent accounts.</span>
              </li>
              <li className="flex items-start gap-3">
                <CheckCircle2 size={18} className="text-emerald-400 mt-0.5 shrink-0" />
                <span><strong>Automated WhatsApp Billing:</strong> Sending 1-click renewal invoices and payment receipts via official Meta WhatsApp Business API channels upon explicit opt-in.</span>
              </li>
              <li className="flex items-start gap-3">
                <CheckCircle2 size={18} className="text-emerald-400 mt-0.5 shrink-0" />
                <span><strong>Offline Edge Synchronization:</strong> Synchronizing local gym edge gateway caches so turnstiles continue opening even during gym internet interruptions.</span>
              </li>
              <li className="flex items-start gap-3">
                <CheckCircle2 size={18} className="text-emerald-400 mt-0.5 shrink-0" />
                <span><strong>Facility Analytics & Occupancy:</strong> Providing owners with real-time floor occupancy graphs, peak congestion alerts, and supplement sales reports.</span>
              </li>
            </ul>
          </section>

          {/* Section 4 */}
          <section className="space-y-4">
            <h2 className="font-manrope font-bold text-2xl text-white tracking-tight flex items-center gap-2.5">
              <span className="text-[#7b39fc] font-mono text-lg">04.</span>
              Data Security & Encryption
            </h2>
            <p>
              EZTRACK implements stringent defense-in-depth security controls across all architectural tiers:
            </p>
            <div className="p-6 rounded-2xl bg-[#0c0919] border border-[#7b39fc]/30 space-y-3">
              <div className="flex items-center gap-3 text-white font-manrope font-semibold">
                <KeyRound size={20} className="text-[#7b39fc]" />
                <span>Enterprise Cryptographic Safeguards</span>
              </div>
              <ul className="space-y-2 text-sm text-white/70">
                <li>• All data in transit is encrypted using <strong>TLS 1.3</strong> with Perfect Forward Secrecy.</li>
                <li>• Databases, member registries, and backups are encrypted at rest with <strong>AES-256</strong>.</li>
                <li>• Double-submit cryptographic CSRF tokens and token-family rotation protect all session interactions.</li>
                <li>• Strict multi-tenant isolation ensures no gym can ever query or access another club&apos;s records.</li>
              </ul>
            </div>
          </section>

          {/* Section 5 */}
          <section className="space-y-4">
            <h2 className="font-manrope font-bold text-2xl text-white tracking-tight flex items-center gap-2.5">
              <span className="text-[#7b39fc] font-mono text-lg">05.</span>
              Third-Party Data Processors
            </h2>
            <p>
              We partner solely with certified infrastructure and messaging providers bound by strict Data Processing Agreements (DPAs):
            </p>
            <ul className="list-disc list-inside space-y-2 text-white/70 pl-2">
              <li><strong className="text-white">Meta WhatsApp Cloud API:</strong> For transactional payment reminder dispatches.</li>
              <li><strong className="text-white">Stripe / Razorpay:</strong> For PCI-DSS Level 1 compliant card tokenization and automated ACH dues.</li>
              <li><strong className="text-white">Cloudflare & AWS:</strong> For low-latency CDN edge caching, WAF DDoS defense, and encrypted database hosting.</li>
            </ul>
          </section>

          {/* Section 6 */}
          <section className="space-y-4">
            <h2 className="font-manrope font-bold text-2xl text-white tracking-tight flex items-center gap-2.5">
              <span className="text-[#7b39fc] font-mono text-lg">06.</span>
              Member Rights & Data Deletion
            </h2>
            <p>
              Gym owners and their individual members possess full rights under applicable data protection regulations (including GDPR, CCPA, and statutory privacy laws):
            </p>
            <p>
              Administrators can export a member&apos;s full profile, attendance logs, and transaction ledger in CSV or PDF format at any time. When a member requests account termination, EZTRACK permanently purges their record, biometric templates, and associated turnstile authorizations across cloud databases and edge gateway caches within 30 days.
            </p>
          </section>

          {/* Section 7 */}
          <section className="space-y-4 border-t border-white/[0.08] pt-10">
            <h2 className="font-manrope font-bold text-2xl text-white tracking-tight flex items-center gap-2.5">
              <span className="text-[#7b39fc] font-mono text-lg">07.</span>
              Contact Our Data Protection Officer
            </h2>
            <p>
              For privacy inquiries, audit requests, or to exercise your statutory data protection rights, please contact our Data Governance Officer:
            </p>
            <div className="inline-flex items-center gap-3 px-5 py-3 rounded-xl bg-white/5 border border-white/10 text-white font-mono text-sm">
              <Mail size={16} className="text-[#a78bfa]" />
              <span>privacy@eztrack.com</span>
            </div>
          </section>

        </div>

      </main>

      {/* Footer */}
      <footer className="w-full border-t border-white/[0.08] bg-[#07050f] py-8">
        <div className="w-full max-w-[1100px] mx-auto px-4 sm:px-8 flex flex-col sm:flex-row items-center justify-between text-xs font-mono text-white/40 gap-4">
          <div>
            © 2026 EZTRACK Technologies. All rights reserved.
          </div>
          <div className="flex items-center gap-6">
            <Link href="/" className="hover:text-white transition-colors">Home</Link>
            <Link href="/about" className="hover:text-white transition-colors">About</Link>
            <Link href="/login" className="hover:text-white transition-colors">Sign In</Link>
          </div>
        </div>
      </footer>

    </div>
  );
}
