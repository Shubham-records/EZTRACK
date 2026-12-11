"use client";
import React, { useState, useEffect, useRef, useMemo, lazy, Suspense } from "react";
import Link from "next/link";
import { 
  ArrowRight, 
  Menu, 
  X, 
  Check, 
  Zap, 
  ShieldCheck, 
  QrCode, 
  ShoppingBag, 
  TrendingUp, 
  Activity, 
  CreditCard, 
  Clock, 
  Sliders, 
  DollarSign, 
  Dumbbell, 
  ChevronDown, 
  ChevronUp,
  Sparkles, 
  Users, 
  Flame, 
  Layers, 
  Lock, 
  Cpu, 
  CheckCircle2, 
  AlertTriangle,
  Play,
  Receipt,
  FileSpreadsheet,
  Star,
  Search,
  Filter,
  RefreshCw,
  Send,
  HelpCircle
} from "lucide-react";
import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import useIsMobile from "../webapp/utils/useIsMobile";

if (typeof window !== "undefined") {
  gsap.registerPlugin(ScrollTrigger);
}

export default function WebsiteMain() {
  const mainRef = useRef(null);
  const { isMobile, isLoading: isDeviceLoading } = useIsMobile();
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [mounted, setMounted] = useState(false);

  // Active Interactive Demo Tab
  const [activeTab, setActiveTab] = useState("turnstile"); // 'turnstile' | 'members' | 'financials' | 'staff'

  // Interactive Live Check-in Feed simulation
  const [liveCheckins, setLiveCheckins] = useState([
    { id: 1, name: "Sarah Jenkins", tier: "Annual Elite Pass", time: "Just now", status: "Access Granted", latency: "0.12s", gate: "Turnstile Gate #1" },
    { id: 2, name: "Marcus Vance", tier: "CrossFit Pro Tier", time: "28s ago", status: "Access Granted", latency: "0.18s", gate: "VIP Speed Gate" },
    { id: 3, name: "Elena Rostova", tier: "Morning Peak Plan", time: "1m ago", status: "Access Granted", latency: "0.14s", gate: "Turnstile Gate #2" },
  ]);

  // Interactive ROI Calculator State
  const [memberCount, setMemberCount] = useState(450);
  const [monthlyDues, setMonthlyDues] = useState(65);
  const [leakageRate, setLeakageRate] = useState(14); // % unpaid or tailgating leakage

  // Pricing Toggle (Monthly vs Annual) & Dynamic Public Plans
  const [annualBilling, setAnnualBilling] = useState(true);
  const [publicPlans, setPublicPlans] = useState(null);
  const [trialDays, setTrialDays] = useState(7);

  // Interactive POS widget state inside Bento
  const [selectedPosItem, setSelectedPosItem] = useState(1);
  const [posTabStatus, setPosTabStatus] = useState("charged");

  // Member directory search query in interactive demo
  const [memberSearchQuery, setMemberSearchQuery] = useState("");

  // FAQ open/close accordion state
  const [openFaq, setOpenFaq] = useState(0);

  // Live Time
  const [currentTime, setCurrentTime] = useState("");

  useEffect(() => {
    setMounted(true);
    const token = typeof window !== "undefined" ? localStorage.getItem("eztracker_jwt_access_control_token") : null;
    setIsLoggedIn(!!token);

    const updateClock = () => {
      const now = new Date();
      setCurrentTime(now.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }));
    };
    updateClock();
    const interval = setInterval(updateClock, 1000);
    return () => clearInterval(interval);
  }, []);

  // GSAP Cinematic Entrance & Scroll Animations (Fail-Safe, Auto-Clearing)
  useEffect(() => {
    if (!mounted || typeof window === "undefined") return;

    const ctx = gsap.context(() => {
      // 1. Hero Stagger Timeline (Plays immediately on load)
      const tl = gsap.timeline({ defaults: { ease: "power3.out" } });

      tl.fromTo(".gsap-hero-pill", 
        { opacity: 0, y: -20 }, 
        { opacity: 1, y: 0, duration: 0.8, clearProps: "all" }
      )
      .fromTo(".gsap-hero-title", 
        { opacity: 0, y: 40 }, 
        { opacity: 1, y: 0, duration: 1, clearProps: "all" }, 
        "-=0.5"
      )
      .fromTo(".gsap-hero-subtext", 
        { opacity: 0, y: 25 }, 
        { opacity: 1, y: 0, duration: 0.8, clearProps: "all" }, 
        "-=0.6"
      )
      .fromTo(".gsap-hero-ctas", 
        { opacity: 0, y: 20 }, 
        { opacity: 1, y: 0, duration: 0.8, clearProps: "all" }, 
        "-=0.6"
      )
      .fromTo(".gsap-hero-dashboard", 
        { opacity: 0, y: 50, scale: 0.97 }, 
        { opacity: 1, y: 0, scale: 1, duration: 1.1, ease: "power3.out", clearProps: "all" }, 
        "-=0.6"
      );

      // 2. Ambient Floating / Breathing Glow Orbs
      gsap.to(".gsap-glow-orb", {
        scale: 1.15,
        opacity: 0.85,
        duration: 4.5,
        repeat: -1,
        yoyo: true,
        ease: "sine.inOut",
      });

      // 3. Partner Logos Bar Entrance
      gsap.fromTo(".gsap-partner-bar",
        { opacity: 0, y: 25 },
        {
          opacity: 1,
          y: 0,
          duration: 0.8,
          scrollTrigger: {
            trigger: ".gsap-partner-bar",
            start: "top 95%",
            once: true,
          },
          clearProps: "all"
        }
      );

      // 4. Bento Section Heading
      gsap.fromTo(".gsap-bento-header",
        { opacity: 0, y: 30 },
        {
          opacity: 1,
          y: 0,
          duration: 0.8,
          scrollTrigger: {
            trigger: ".gsap-bento-header",
            start: "top 95%",
            once: true,
          },
          clearProps: "all"
        }
      );

      // 5. Bento Cards - EACH CARD TRIGGERS ON ITSELF WITH CLEARPROPS
      const bentoCards = gsap.utils.toArray(".gsap-bento-card");
      bentoCards.forEach((card, i) => {
        gsap.fromTo(card,
          { opacity: 0, y: 35 },
          {
            opacity: 1,
            y: 0,
            duration: 0.75,
            delay: (i % 2) * 0.12,
            scrollTrigger: {
              trigger: card,
              start: "top 95%",
              once: true,
            },
            clearProps: "all"
          }
        );
      });

      // 6. Interactive Software Console
      gsap.fromTo(".gsap-console-container",
        { opacity: 0, y: 35 },
        {
          opacity: 1,
          y: 0,
          duration: 0.85,
          scrollTrigger: {
            trigger: ".gsap-console-container",
            start: "top 95%",
            once: true,
          },
          clearProps: "all"
        }
      );

      // 7. ROI Calculator Bento
      gsap.fromTo(".gsap-roi-container",
        { opacity: 0, y: 35 },
        {
          opacity: 1,
          y: 0,
          duration: 0.85,
          scrollTrigger: {
            trigger: ".gsap-roi-container",
            start: "top 95%",
            once: true,
          },
          clearProps: "all"
        }
      );

      // 8. Metric Stats Cards
      const metricCards = gsap.utils.toArray(".gsap-metric-card");
      metricCards.forEach((metric, i) => {
        gsap.fromTo(metric,
          { opacity: 0, y: 25 },
          {
            opacity: 1,
            y: 0,
            duration: 0.7,
            delay: i * 0.08,
            scrollTrigger: {
              trigger: metric,
              start: "top 95%",
              once: true,
            },
            clearProps: "all"
          }
        );
      });

      // 9. Pricing Matrix Cards - EACH CARD TRIGGERS ON ITSELF WITH CLEARPROPS
      const pricingCards = gsap.utils.toArray(".gsap-pricing-card");
      pricingCards.forEach((pCard, i) => {
        gsap.fromTo(pCard,
          { opacity: 0, y: 35 },
          {
            opacity: 1,
            y: 0,
            duration: 0.8,
            delay: i * 0.1,
            scrollTrigger: {
              trigger: pCard,
              start: "top 95%",
              once: true,
            },
            clearProps: "all"
          }
        );
      });

      // 10. Hardware FAQ Accordion
      gsap.fromTo(".gsap-faq-container",
        { opacity: 0, y: 30 },
        {
          opacity: 1,
          y: 0,
          duration: 0.8,
          scrollTrigger: {
            trigger: ".gsap-faq-container",
            start: "top 95%",
            once: true,
          },
          clearProps: "all"
        }
      );

      // Refresh ScrollTrigger after DOM has settled to ensure 100% accurate coordinates
      const t1 = setTimeout(() => ScrollTrigger.refresh(), 200);
      const t2 = setTimeout(() => ScrollTrigger.refresh(), 800);

      return () => {
        clearTimeout(t1);
        clearTimeout(t2);
      };

    }, mainRef);

    return () => ctx.revert();
  }, [mounted]);

  // Fetch public pricing plans from backend (keep hardcoded fallback on failure)
  useEffect(() => {
    let active = true;
    const rawApiUrl = process.env.NEXT_PUBLIC_API_URL || "";
    const apiBase = rawApiUrl.endsWith("/") ? rawApiUrl.slice(0, -1) : rawApiUrl;
    fetch(`${apiBase}/api/public/plans`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data || !Array.isArray(data.plans) || data.plans.length === 0) return;
        setPublicPlans(data.plans);
        if (data.trialDays != null) {
          setTrialDays(data.trialDays);
        }
      })
      .catch(() => {
        // Keep hardcoded fallback pricing cards if fetch fails
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (mounted && publicPlans && typeof window !== "undefined") {
      const t = setTimeout(() => ScrollTrigger.refresh(), 100);
      return () => clearTimeout(t);
    }
  }, [mounted, publicPlans]);

  // Simulated real-time check-in stream
  useEffect(() => {
    const candidates = [
      { name: "Siddharth Rao", tier: "Strength Pro Plan", latency: "0.11s", status: "Access Granted", gate: "Turnstile Gate #1" },
      { name: "Chloe Dupont", tier: "Pilates & Core Pass", latency: "0.15s", status: "Access Granted", gate: "VIP Speed Gate" },
      { name: "Liam O'Connor", tier: "Elite Annual Pass", latency: "0.09s", status: "Access Granted", gate: "Turnstile Gate #2" },
      { name: "Amara Davis", tier: "Student Off-Peak", latency: "0.13s", status: "Access Granted", gate: "Turnstile Gate #1" },
    ];
    let index = 0;
    const feedInterval = setInterval(() => {
      const newCandidate = candidates[index % candidates.length];
      setLiveCheckins(prev => [
        { ...newCandidate, id: Date.now(), time: "Just now" },
        ...prev.slice(0, 3).map((item, idx) => ({ ...item, time: `${(idx + 1) * 32}s ago` }))
      ]);
      index++;
    }, 4000);

    return () => clearInterval(feedInterval);
  }, []);

  // Enhanced ROI Mathematics
  const calculatedRoi = useMemo(() => {
    // Unpaid & tailgating leakage recovered by turnstiles & automated WhatsApp billing
    const recoveredDues = Math.round(memberCount * monthlyDues * 12 * (leakageRate / 100) * 0.78);
    // WhatsApp auto-renewal conversions
    const whatsappRecovery = Math.round(memberCount * monthlyDues * 12 * 0.08);
    // Pro-shop / supplement tab checkout lift
    const supplementRevenueLift = Math.round(memberCount * 9.5 * 12);
    // Hours saved for front desk staff
    const hoursSavedPerMonth = Math.round((memberCount / 350) * 52);

    return {
      turnstileRecovery: recoveredDues,
      whatsappRecovery,
      supplementRevenueLift,
      hoursSavedPerMonth,
      totalNetValue: recoveredDues + whatsappRecovery + supplementRevenueLift
    };
  }, [memberCount, monthlyDues, leakageRate]);

  const demoMembers = useMemo(() => {
    const list = [
      { id: "MB-1082", name: "Sarah Jenkins", email: "sarah.j@gmail.com", tier: "Annual Elite", status: "Active", dues: "$65/mo", renewal: "Oct 28, 2026", visits: 18 },
      { id: "MB-1083", name: "Marcus Vance", email: "m.vance@live.com", tier: "CrossFit Pro", status: "Active", dues: "$85/mo", renewal: "Nov 04, 2026", visits: 24 },
      { id: "MB-1084", name: "David Sterling", email: "david.s@corp.io", tier: "General Access", status: "Renewal Due", dues: "$55/mo", renewal: "Tomorrow", visits: 12 },
      { id: "MB-1085", name: "Elena Rostova", email: "elena.r@outlook.com", tier: "Morning Pass", status: "Active", dues: "$45/mo", renewal: "Dec 12, 2026", visits: 15 },
      { id: "MB-1086", name: "Jordan Brooks", email: "jordan.b@icloud.com", tier: "Strength Pro", status: "Overdue (WhatsApp Sent)", dues: "$65/mo", renewal: "2 days ago", visits: 9 },
    ];
    if (!memberSearchQuery.trim()) return list;
    return list.filter(m => 
      m.name.toLowerCase().includes(memberSearchQuery.toLowerCase()) ||
      m.tier.toLowerCase().includes(memberSearchQuery.toLowerCase()) ||
      m.email.toLowerCase().includes(memberSearchQuery.toLowerCase())
    );
  }, [memberSearchQuery]);

  const faqs = [
    {
      q: "Which turnstiles and biometric access hardware does EZTRACK support?",
      a: "EZTRACK integrates directly via IP network controllers (Wiegand 26/34, TCP/IP, and RS485). We support leading hardware including Hikvision, Dahua, ZKTeco, Suprema, turnstile tripod gates, flap barrier speed gates, and magnetic doors with offline caching if your gym internet drops."
    },
    {
      q: "How does the automated WhatsApp billing work without getting blocked?",
      a: "We connect through the official Meta WhatsApp Business API with pre-approved transaction templates. Messages are delivered reliably with interactive 1-click payment links (Apple Pay, Google Pay, UPI, and Credit Card) and automatic PDF receipts."
    },
    {
      q: "Can we migrate our member database from Mindbody, Zen Planner, or Excel?",
      a: "Yes. Our automated migration engine imports your members, existing membership plans, renewal dates, and payment history in under 15 minutes via CSV with zero downtime."
    },
    {
      q: "What happens if our gym internet connection drops?",
      a: "EZTRACK includes local gateway edge synchronization. When offline, turnstiles continue verifying active members from local cryptographic caches without delays, then automatically sync attendance telemetry once internet is restored."
    },
    {
      q: "Is there any hardware lock-in or setup fee?",
      a: "None. All plans are month-to-month with zero long-term commitments or hidden hardware lock-in. You can upgrade, pause, or export your full data anytime."
    }
  ];

  if (!mounted) {
    return <div className="min-h-screen bg-[#07060d] text-white" />;
  }

  return (
    <div ref={mainRef} className="min-h-screen bg-[#07060d] text-[#f6f7f9] font-inter antialiased selection:bg-[#7b39fc]/40 selection:text-white overflow-x-hidden relative">
      
      {/* ================= 1. FULL-SCREEN VIDEO HERO SECTION (Preserved & Top-Notch) ================= */}
      <section className="relative min-h-screen w-full flex flex-col justify-between overflow-hidden">
        
        {/* Full-screen absolute-positioned HTML5 video background */}
        <video 
          autoPlay 
          loop 
          muted 
          playsInline 
          className="absolute inset-0 w-full h-full object-cover z-0 pointer-events-none"
        >
          <source 
            src="https://d8j0ntlcm91z4.cloudfront.net/user_38xzZboKViGWJOttwIXH07lWA1P/hf_20260210_031346_d87182fb-b0af-4273-84d1-c6fd17d6bf0f.mp4" 
            type="video/mp4" 
          />
        </video>

        {/* NAVBAR COMPONENT (Top Overlay) */}
        <header className="relative z-20 w-full px-4 sm:px-8 lg:px-12 py-[16px]">
          <div className="w-full max-w-[1536px] mx-auto flex items-center justify-between">
            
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

            {/* Auth CTA Buttons */}
            <div className="flex items-center gap-2.5 sm:gap-3">
              <Link
                href="/login"
                className="bg-white hover:bg-white/90 text-black rounded-[8px] font-cabin font-medium text-[13px] sm:text-[14px] px-3.5 sm:px-5 py-2 sm:py-2.5 transition-colors shadow-sm"
              >
                Sign In
              </Link>
              <Link
                href={isLoggedIn ? "/webapp" : "/Signup"}
                className="bg-[#7b39fc] hover:bg-[#8f55fd] text-white rounded-[8px] font-cabin font-medium text-[13px] sm:text-[14px] px-3.5 sm:px-5 py-2 sm:py-2.5 transition-colors shadow-lg shadow-[#7b39fc]/30"
              >
                Get Started
              </Link>
            </div>

          </div>
        </header>

        {/* HERO CONTENT CONTAINER */}
        <div className="relative z-10 flex-1 flex flex-col items-center justify-center text-center px-4 sm:px-6 pt-12 pb-8 max-w-[1240px] mx-auto w-full">
          
          {/* Glassmorphic Tagline Pill */}
          <div className="gsap-hero-pill purple-glass rounded-[8px] px-3.5 py-1.5 inline-flex items-center gap-2 mb-8 shadow-sm">
            <span className="w-2 h-2 rounded-full bg-[#7b39fc] animate-pulse"></span>
            <span className="font-cabin font-medium text-xs text-white uppercase tracking-wider">
              Say Hello to EZTRACK v3.2
            </span>
          </div>

          {/* Huge Display Headline with italic "and" */}
          <h1 className="gsap-hero-title font-instrument text-5xl sm:text-7xl lg:text-[88px] text-white tracking-tight leading-[1.04] mb-6 max-w-4xl mx-auto">
            Manage your modern gym effortlessly <span className="italic font-normal px-1">and</span> hassle free
          </h1>

          {/* Subtitle / Paragraph */}
          <p className="gsap-hero-subtext font-inter text-[16px] sm:text-[18px] text-white/80 max-w-[662px] mx-auto mb-10 leading-relaxed font-normal">
            Automate membership admissions, biometric turnstiles, automated WhatsApp fee recovery, and integrated supplement POS from a single cloud dashboard.
          </p>

          {/* CTA Buttons */}
          <div className="gsap-hero-ctas flex flex-col sm:flex-row items-center justify-center gap-4 mb-16 w-full sm:w-auto">
            <a 
              href="#demo"
              className="w-full sm:w-auto bg-[#7b39fc] hover:bg-[#8f55fd] text-white rounded-[10px] font-cabin font-medium text-[16px] px-7 py-3.5 transition-all shadow-lg shadow-[#7b39fc]/30 text-center"
            >
              Book a Free Demo
            </a>
            <Link 
              href={isLoggedIn ? "/webapp" : "/Signup"}
              className="w-full sm:w-auto bg-[#2b2344] hover:bg-[#392e59] text-[#f6f7f9] rounded-[10px] font-cabin font-medium text-[16px] px-7 py-3.5 transition-all border border-white/10 text-center"
            >
              Get Started Now
            </Link>
          </div>

          {/* DASHBOARD HERO IMAGE SHOWCASE (Preserved Wide View) */}
          <div className="gsap-hero-dashboard w-full max-w-[96%] xl:max-w-[1440px] mx-auto px-1 sm:px-4 mb-12">
            <div className="relative rounded-2xl p-[1px] bg-gradient-to-b from-[#a78bfa]/50 via-[#7b39fc]/30 to-transparent shadow-2xl purple-glow-box group">
              <div className="rounded-[15px] bg-[#0c0919]/95 backdrop-blur-xl border border-white/10 overflow-hidden">
                
                {/* Browser Header Bar */}
                <div className="h-11 bg-[#150f28] border-b border-white/10 px-4 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="w-3 h-3 rounded-full bg-rose-500/80"></span>
                    <span className="w-3 h-3 rounded-full bg-amber-500/80"></span>
                    <span className="w-3 h-3 rounded-full bg-emerald-500/80"></span>
                    <span className="ml-3 font-manrope text-xs text-white/60">
                      EZTRACK GYM MANAGEMENT OS // DASHBOARD
                    </span>
                  </div>
                  <div className="flex items-center gap-2 font-manrope text-xs text-white/50">
                    <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
                    <span>ONLINE • LIVE TELEMETRY</span>
                  </div>
                </div>

                {/* Dashboard Screenshot */}
                <div className="relative overflow-hidden bg-[#0a0715]">
                  <img
                    src="/assets/dashboard-hero.png"
                    alt="EZTRACK Gym Management Dashboard"
                    className="w-full h-auto object-cover opacity-95 group-hover:opacity-100 transition-opacity duration-500"
                  />
                  <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[#a78bfa]/40 to-transparent"></div>
                </div>

              </div>
            </div>
          </div>

        </div>

      </section>

      {/* ================= PARTNER LOGOS BAR ================= */}
      <section className="gsap-partner-bar w-full border-y border-white/[0.08] bg-[#0a0814]/80 py-8">
        <div className="w-full max-w-[1440px] mx-auto px-4 sm:px-6">
          <p className="text-center font-mono text-[11px] uppercase tracking-[0.25em] text-white/40 mb-6">
            TRUSTED BY 450+ COMMERCIAL CLUBS & FITNESS CHAINS WORLDWIDE
          </p>
          <div className="flex flex-wrap items-center justify-center gap-8 sm:gap-14 text-white/40 font-manrope font-extrabold text-sm sm:text-base tracking-wider uppercase">
            <span className="hover:text-white transition-colors cursor-default">EQUINOX</span>
            <span className="text-white/20">•</span>
            <span className="hover:text-white transition-colors cursor-default">GOLD&apos;S GYM</span>
            <span className="text-white/20">•</span>
            <span className="hover:text-white transition-colors cursor-default">F45 TRAINING</span>
            <span className="text-white/20">•</span>
            <span className="hover:text-white transition-colors cursor-default">ANYTIME FITNESS</span>
            <span className="text-white/20">•</span>
            <span className="hover:text-white transition-colors cursor-default">PUREGYM</span>
            <span className="text-white/20">•</span>
            <span className="hover:text-white transition-colors cursor-default">BARRY&apos;S</span>
          </div>
        </div>
      </section>

      {/* ================= 2. SERVICES & BENTO CARDS (High-End Future-AGI Obsidian Style) ================= */}
      <section id="services" className="w-full max-w-[96%] xl:max-w-[1440px] mx-auto px-3 sm:px-6 py-28">
        
        <div className="gsap-bento-header flex flex-col md:flex-row md:items-end justify-between mb-16 gap-6">
          <div>
            <div className="purple-glass rounded-[8px] px-3 py-1 inline-flex items-center gap-2 mb-3">
              <span className="w-1.5 h-1.5 rounded-full bg-[#7b39fc]"></span>
              <span className="font-cabin font-medium text-xs text-white uppercase tracking-wider">
                CORE CAPABILITIES
              </span>
            </div>
            <h2 className="font-instrument text-4xl sm:text-6xl text-white tracking-tight mt-2">
              Everything your gym needs to operate <span className="italic font-normal px-1">and</span> thrive
            </h2>
          </div>
          <p className="font-inter text-white/70 max-w-md text-base leading-relaxed">
            Replace chaotic paper logs, manual fee chasing, and hardware disconnections with one integrated operating platform.
          </p>
        </div>

        {/* 4 Architectural Bento Cards with Live Embedded UI Widgets */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
          
          {/* Bento Card 1: Turnstile Gate Controller */}
          <div className="gsap-bento-card rounded-2xl bg-[#0b0817] border border-white/[0.08] hover:border-[#7b39fc]/50 transition-all p-7 sm:p-9 flex flex-col justify-between group relative overflow-hidden shadow-2xl">
            <div className="gsap-glow-orb absolute top-0 right-0 w-64 h-64 bg-[#7b39fc]/10 blur-[90px] pointer-events-none rounded-full" />
            
            <div>
              <div className="flex items-center justify-between mb-6">
                <div className="w-11 h-11 rounded-xl bg-[#7b39fc]/15 border border-[#7b39fc]/30 flex items-center justify-center text-[#a78bfa]">
                  <Cpu size={22} />
                </div>
                <span className="font-mono text-[11px] text-[#a78bfa] bg-[#7b39fc]/15 px-3 py-1 rounded-full border border-[#7b39fc]/30">
                  TCP/IP & WIEGAND READY
                </span>
              </div>

              <h3 className="font-manrope font-bold text-2xl text-white mb-3">
                Biometric & Turnstile Gate Sync
              </h3>
              <p className="font-inter text-white/60 text-sm leading-relaxed mb-6">
                Direct hardware controller synchronization for turnstiles and speed gates. Sub-second authorization with offline cryptographic caching.
              </p>
            </div>

            {/* Embedded Live Widget: Real-Time Gate Scanner Simulation */}
            <div className="mt-4 rounded-xl bg-[#140e29] border border-white/10 p-5 space-y-3">
              <div className="flex items-center justify-between text-xs font-mono pb-3 border-b border-white/10">
                <span className="text-white/60 flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                  CONTROLLER #01 • 192.168.1.120
                </span>
                <span className="text-emerald-400 font-semibold">SYNCHRONIZED (0.12s)</span>
              </div>

              <div className="flex items-center justify-between bg-black/40 rounded-lg p-3 border border-white/5">
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-full bg-[#7b39fc]/30 border border-[#7b39fc]/50 flex items-center justify-center font-bold text-xs text-white">
                    SJ
                  </div>
                  <div>
                    <h5 className="font-manrope font-bold text-sm text-white">Sarah Jenkins</h5>
                    <p className="text-[11px] text-white/50">Elite Annual Pass • Turnstile Gate #1</p>
                  </div>
                </div>
                <span className="px-2.5 py-1 rounded-md text-[11px] font-cabin font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 flex items-center gap-1">
                  <Check size={12} />
                  ACCESS GRANTED
                </span>
              </div>

              <div className="flex items-center justify-between text-[11px] font-manrope text-white/40 pt-1">
                <span>Anti-Passback Protection: ACTIVE</span>
                <span className="text-white/60">1,420 Entries Today</span>
              </div>
            </div>
          </div>

          {/* Bento Card 2: Automated WhatsApp Billing */}
          <div className="gsap-bento-card rounded-2xl bg-[#0b0817] border border-white/[0.08] hover:border-[#7b39fc]/50 transition-all p-7 sm:p-9 flex flex-col justify-between group relative overflow-hidden shadow-2xl">
            <div className="gsap-glow-orb absolute top-0 right-0 w-64 h-64 bg-[#7b39fc]/10 blur-[90px] pointer-events-none rounded-full" />
            
            <div>
              <div className="flex items-center justify-between mb-6">
                <div className="w-11 h-11 rounded-xl bg-[#7b39fc]/15 border border-[#7b39fc]/30 flex items-center justify-center text-[#a78bfa]">
                  <Send size={20} />
                </div>
                <span className="font-mono text-[11px] text-emerald-400 bg-emerald-500/10 px-3 py-1 rounded-full border border-emerald-500/20">
                  META API OFFICIAL BOT
                </span>
              </div>

              <h3 className="font-manrope font-bold text-2xl text-white mb-3">
                Automated WhatsApp Dues Recovery
              </h3>
              <p className="font-inter text-white/60 text-sm leading-relaxed mb-6">
                Zero manual phone calls. Automatic interactive renewal notices sent 3 days before expiry with 1-click Apple Pay, UPI, and Card checkout.
              </p>
            </div>

            {/* Embedded Live Widget: Authentic Dark-Mode WhatsApp Chat Preview */}
            <div className="mt-4 rounded-xl bg-[#140e29] border border-white/10 p-5 space-y-3">
              <div className="flex items-center justify-between text-xs font-mono pb-2 border-b border-white/10 text-white/60">
                <span className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-emerald-400" />
                  EZTRACK BILLING ENGINE
                </span>
                <span>DELIVERED (100%)</span>
              </div>

              <div className="bg-[#1c1538] rounded-xl p-3.5 border border-white/10 space-y-2">
                <p className="text-xs text-white/90 leading-relaxed font-inter">
                  Hi Marcus! Your Iron Forge Gym pass renews tomorrow ($65.00). Tap below to renew in 1 second:
                </p>
                <div className="flex items-center justify-between bg-black/40 rounded-lg p-2.5 border border-white/10">
                  <span className="text-xs font-cabin font-bold text-[#a78bfa] flex items-center gap-1.5">
                    <CreditCard size={14} />
                    1-CLICK APPLE PAY / UPI
                  </span>
                  <span className="text-xs font-bold text-white">$65.00</span>
                </div>
              </div>

              <div className="flex items-center justify-between text-[11px] font-mono text-emerald-400 pt-1">
                <span>STATUS: PAID INSTANTLY</span>
                <span>INVOICE #8841 SENT ✓</span>
              </div>
            </div>
          </div>

          {/* Bento Card 3: Integrated Supplement POS */}
          <div className="gsap-bento-card rounded-2xl bg-[#0b0817] border border-white/[0.08] hover:border-[#7b39fc]/50 transition-all p-7 sm:p-9 flex flex-col justify-between group relative overflow-hidden shadow-2xl">
            <div className="gsap-glow-orb absolute top-0 right-0 w-64 h-64 bg-[#7b39fc]/10 blur-[90px] pointer-events-none rounded-full" />
            
            <div>
              <div className="flex items-center justify-between mb-6">
                <div className="w-11 h-11 rounded-xl bg-[#7b39fc]/15 border border-[#7b39fc]/30 flex items-center justify-center text-[#a78bfa]">
                  <ShoppingBag size={20} />
                </div>
                <span className="font-mono text-[11px] text-[#a78bfa] bg-[#7b39fc]/15 px-3 py-1 rounded-full border border-[#7b39fc]/30">
                  THERMAL RECEIPT READY
                </span>
              </div>

              <h3 className="font-manrope font-bold text-2xl text-white mb-3">
                Smart Supplement POS & Member Tabs
              </h3>
              <p className="font-inter text-white/60 text-sm leading-relaxed mb-6">
                Rapid front-counter checkout for whey protein, creatine, drinks, and apparel. Charge directly to member accounts or accept instant cash/card.
              </p>
            </div>

            {/* Embedded Live Widget: Mini Interactive POS Counter */}
            <div className="mt-4 rounded-xl bg-[#140e29] border border-white/10 p-5 space-y-3">
              <div className="flex items-center justify-between text-xs font-mono pb-2 border-b border-white/10 text-white/60">
                <span>QUICK-SALE TERMINAL</span>
                <span className="text-[#a78bfa]">TAB: DAVID STERLING</span>
              </div>

              <div className="grid grid-cols-3 gap-2">
                {[
                  { id: 1, name: "Whey Isolate", price: "$64.00", stock: "18 in stock" },
                  { id: 2, name: "Creatine 300g", price: "$28.50", stock: "34 in stock" },
                  { id: 3, name: "Pre-Workout", price: "$38.00", stock: "12 in stock" },
                ].map((item) => (
                  <button
                    key={item.id}
                    onClick={() => setSelectedPosItem(item.id)}
                    className={`p-2.5 rounded-lg text-left transition-all cursor-pointer border ${
                      selectedPosItem === item.id 
                        ? "bg-[#7b39fc]/20 border-[#7b39fc] text-white" 
                        : "bg-black/30 border-white/5 text-white/60 hover:text-white"
                    }`}
                  >
                    <div className="font-manrope font-bold text-xs">{item.name}</div>
                    <div className="text-white font-mono text-xs mt-1">{item.price}</div>
                    <div className="text-[10px] text-white/40 mt-0.5">{item.stock}</div>
                  </button>
                ))}
              </div>

              <div className="flex items-center justify-between pt-2">
                <span className="text-xs font-manrope text-white/60">Tax & Ledger Sync</span>
                <button
                  onClick={() => setPosTabStatus(posTabStatus === "charged" ? "reconciled" : "charged")}
                  className="px-4 py-1.5 rounded-lg bg-[#7b39fc] hover:bg-[#8f55fd] text-white text-xs font-cabin font-medium transition-colors cursor-pointer"
                >
                  {posTabStatus === "charged" ? "Charged to Member Tab ✓" : "Receipt Dispatched"}
                </button>
              </div>
            </div>
          </div>

          {/* Bento Card 4: Executive Financials & Audit Logs */}
          <div className="gsap-bento-card rounded-2xl bg-[#0b0817] border border-white/[0.08] hover:border-[#7b39fc]/50 transition-all p-7 sm:p-9 flex flex-col justify-between group relative overflow-hidden shadow-2xl">
            <div className="gsap-glow-orb absolute top-0 right-0 w-64 h-64 bg-[#7b39fc]/10 blur-[90px] pointer-events-none rounded-full" />
            
            <div>
              <div className="flex items-center justify-between mb-6">
                <div className="w-11 h-11 rounded-xl bg-[#7b39fc]/15 border border-[#7b39fc]/30 flex items-center justify-center text-[#a78bfa]">
                  <TrendingUp size={20} />
                </div>
                <span className="font-mono text-[11px] text-amber-400 bg-amber-500/10 px-3 py-1 rounded-full border border-amber-500/20">
                  REAL-TIME LEDGER
                </span>
              </div>

              <h3 className="font-manrope font-bold text-2xl text-white mb-3">
                Attendance Heatmaps & Financial Audits
              </h3>
              <p className="font-inter text-white/60 text-sm leading-relaxed mb-6">
                Track peak hours, daily cash reconciliation, and staff shift actions with an tamper-proof audit log for total peace of mind.
              </p>
            </div>

            {/* Embedded Live Widget: Live Density & Fiscal Telemetry */}
            <div className="mt-4 rounded-xl bg-[#140e29] border border-white/10 p-5 space-y-3">
              <div className="flex items-center justify-between text-xs font-mono pb-2 border-b border-white/10">
                <span className="text-white/60">LIVE FACILITY DENSITY</span>
                <span className="text-emerald-400 font-bold">78% OCCUPANCY (84 ATHLETES)</span>
              </div>

              {/* Peak Hour Bars */}
              <div className="h-20 flex items-end gap-2 pt-2">
                {[
                  { time: "6 AM", h: "40%" },
                  { time: "9 AM", h: "65%" },
                  { time: "12 PM", h: "50%" },
                  { time: "3 PM", h: "45%" },
                  { time: "6 PM", h: "95%", peak: true },
                  { time: "9 PM", h: "60%" },
                ].map((bar, i) => (
                  <div key={i} className="flex-1 flex flex-col items-center gap-1.5 h-full justify-end">
                    <div 
                      className={`w-full rounded-t transition-all ${
                        bar.peak ? "bg-[#7b39fc] shadow-lg shadow-[#7b39fc]/50" : "bg-white/15"
                      }`}
                      style={{ height: bar.h }}
                    />
                    <span className="text-[10px] font-mono text-white/40">{bar.time}</span>
                  </div>
                ))}
              </div>

              <div className="flex items-center justify-between text-[11px] font-manrope text-white/50 pt-1">
                <span>Peak Shift: 5:30 PM – 8:00 PM</span>
                <span className="text-white/70">Staff: Coach Eric & Front Desk 2</span>
              </div>
            </div>
          </div>

        </div>

      </section>

      {/* ================= 3. INTERACTIVE SOFTWARE CONSOLE (Live Simulation from Image 2) ================= */}
      <section id="demo" className="gsap-console-container w-full max-w-[96%] xl:max-w-[1440px] mx-auto px-3 sm:px-6 py-24 border-t border-white/[0.08]">
        
        <div className="text-center max-w-3xl mx-auto mb-14">
          <div className="purple-glass rounded-[8px] px-3.5 py-1.5 inline-flex items-center gap-2 mb-4">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            <span className="font-cabin font-medium text-xs text-white uppercase tracking-wider">
              INTERACTIVE SOFTWARE CONSOLE
            </span>
          </div>
          <h2 className="font-instrument text-4xl sm:text-6xl text-white tracking-tight">
            Explore the live software in action
          </h2>
          <p className="font-inter text-white/60 text-base mt-3">
            Click across real software modules to test turnstile throughput, member operations, and automated billing.
          </p>

          {/* Module Selector Pill Bar */}
          <div className="inline-flex p-1 rounded-xl bg-[#0f0b1e] border border-white/10 mt-8">
            {[
              { id: "turnstile", label: "Turnstile Stream", icon: QrCode },
              { id: "members", label: "Member Directory", icon: Users },
              { id: "financials", label: "Financial Ledger", icon: TrendingUp },
              { id: "staff", label: "Staff Dispatch", icon: ShieldCheck },
            ].map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  onClick={() => setActiveTab(tab.id)}
                  className={`px-4 sm:px-5 py-2.5 rounded-lg font-cabin font-medium text-xs sm:text-sm transition-all flex items-center gap-2 cursor-pointer ${
                    isActive 
                      ? "bg-[#7b39fc] text-white shadow-lg shadow-[#7b39fc]/30" 
                      : "text-white/60 hover:text-white"
                  }`}
                >
                  <Icon size={16} />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Console Container */}
        <div className="rounded-2xl bg-[#0b0817] border border-white/[0.08] p-6 sm:p-10 shadow-2xl relative overflow-hidden">
          
          {/* Top KPI Metrics Bar */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pb-8 mb-8 border-b border-white/[0.08]">
            <div className="p-4 rounded-xl bg-white/[0.02] border border-white/5">
              <span className="text-[11px] font-mono text-white/50 uppercase">MONTHLY RUN RATE (MRR)</span>
              <div className="font-manrope text-3xl font-extrabold text-white mt-1">$47,890</div>
              <span className="text-xs text-emerald-400 font-mono mt-1 block">+18.4% YoY Growth</span>
            </div>

            <div className="p-4 rounded-xl bg-white/[0.02] border border-white/5">
              <span className="text-[11px] font-mono text-white/50 uppercase">ACTIVE MEMBERSHIPS</span>
              <div className="font-manrope text-3xl font-extrabold text-white mt-1">4,280</div>
              <span className="text-xs text-[#a78bfa] font-mono mt-1 block">98.2% Retention Index</span>
            </div>

            <div className="p-4 rounded-xl bg-white/[0.02] border border-white/5">
              <span className="text-[11px] font-mono text-white/50 uppercase">TURNSTILE CLEARANCE LATENCY</span>
              <div className="font-manrope text-3xl font-extrabold text-white mt-1">0.18s</div>
              <span className="text-xs text-emerald-400 font-mono mt-1 block">99.99% Hardware Uptime</span>
            </div>
          </div>

          {/* TAB 1: TURNSTILE STREAM */}
          {activeTab === "turnstile" && (
            <div className="space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-xl bg-[#140e29] border border-white/10">
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-lg bg-[#7b39fc]/20 flex items-center justify-center text-[#a78bfa]">
                    <Activity size={18} />
                  </div>
                  <div>
                    <h4 className="font-manrope font-bold text-sm text-white">Live Hardware Sensor Stream</h4>
                    <p className="text-xs text-white/50">Listening for RFID cards, biometric scans, and dynamic QR passes</p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
                  <span className="text-xs font-mono text-emerald-400">4 GATES ACTIVE • 0 LATENCY</span>
                </div>
              </div>

              <div className="space-y-2.5">
                {liveCheckins.map((entry) => (
                  <div 
                    key={entry.id}
                    className="p-4 rounded-xl bg-black/40 border border-white/5 hover:border-white/15 transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3.5">
                      <div className="w-10 h-10 rounded-full bg-[#1e1738] border border-white/10 flex items-center justify-center font-bold text-xs text-[#a78bfa]">
                        {entry.name.slice(0, 2).toUpperCase()}
                      </div>
                      <div>
                        <div className="font-manrope font-bold text-sm text-white flex items-center gap-2">
                          <span>{entry.name}</span>
                          <span className="text-[10px] font-mono text-white/40">[{entry.latency}]</span>
                        </div>
                        <span className="text-xs text-white/50">{entry.tier} • {entry.gate}</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-4">
                      <span className="text-xs font-mono text-white/40">{entry.time}</span>
                      <span className="px-3 py-1 rounded-full text-xs font-cabin font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 flex items-center gap-1.5">
                        <Check size={13} />
                        {entry.status}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* TAB 2: MEMBER DIRECTORY */}
          {activeTab === "members" && (
            <div className="space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="relative flex-1 max-w-md">
                  <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-white/40" />
                  <input
                    type="text"
                    placeholder="Search by member name, tier, or email..."
                    value={memberSearchQuery}
                    onChange={(e) => setMemberSearchQuery(e.target.value)}
                    className="w-full bg-[#140e29] border border-white/10 rounded-xl pl-10 pr-4 py-2.5 text-xs text-white placeholder:text-white/30 outline-none focus:border-[#7b39fc] transition-all font-manrope"
                  />
                </div>
                <div className="flex items-center gap-2 text-xs font-manrope text-white/50">
                  <span>Showing {demoMembers.length} records</span>
                  <button 
                    onClick={() => setMemberSearchQuery("")}
                    className="text-[#a78bfa] hover:underline cursor-pointer"
                  >
                    Reset
                  </button>
                </div>
              </div>

              <div className="overflow-x-auto rounded-xl border border-white/10">
                <table className="w-full text-left font-manrope text-xs">
                  <thead className="bg-[#140e29] text-white/50 uppercase tracking-wider font-mono text-[10px] border-b border-white/10">
                    <tr>
                      <th className="py-3 px-4">Member</th>
                      <th className="py-3 px-4">Plan Tier</th>
                      <th className="py-3 px-4">Status</th>
                      <th className="py-3 px-4">Monthly Dues</th>
                      <th className="py-3 px-4">Next Renewal</th>
                      <th className="py-3 px-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {demoMembers.map((m) => (
                      <tr key={m.id} className="hover:bg-white/[0.02] transition-colors">
                        <td className="py-3.5 px-4 font-semibold text-white">
                          <div>{m.name}</div>
                          <div className="text-[10px] text-white/40 font-mono">{m.email}</div>
                        </td>
                        <td className="py-3.5 px-4 text-white/80">{m.tier}</td>
                        <td className="py-3.5 px-4">
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                            m.status.includes("Overdue") 
                              ? "bg-rose-500/10 text-rose-400 border border-rose-500/20"
                              : m.status.includes("Renewal")
                              ? "bg-amber-500/10 text-amber-400 border border-amber-500/20"
                              : "bg-emerald-500/10 text-emerald-400 border border-emerald-500/20"
                          }`}>
                            {m.status}
                          </span>
                        </td>
                        <td className="py-3.5 px-4 font-mono text-white/80">{m.dues}</td>
                        <td className="py-3.5 px-4 text-white/60">{m.renewal}</td>
                        <td className="py-3.5 px-4 text-right">
                          <button className="px-3 py-1 rounded bg-[#7b39fc]/20 text-[#a78bfa] hover:bg-[#7b39fc] hover:text-white transition-all text-[11px] font-cabin font-medium cursor-pointer">
                            Manage
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* TAB 3: FINANCIAL LEDGER */}
          {activeTab === "financials" && (
            <div className="space-y-6">
              <div className="p-6 rounded-xl bg-white/[0.02] border border-white/5">
                <div className="flex items-center justify-between mb-6">
                  <div>
                    <h4 className="font-manrope font-bold text-sm text-white">Dues Recovery & Revenue Trajectory</h4>
                    <p className="text-xs text-white/50 font-manrope">Fiscal Performance by Automated Collections</p>
                  </div>
                  <div className="flex items-center gap-4 text-xs font-mono">
                    <span className="flex items-center gap-1.5 text-[#a78bfa]">
                      <span className="w-2.5 h-2.5 rounded-sm bg-[#7b39fc]" /> DIRECT DUES
                    </span>
                    <span className="flex items-center gap-1.5 text-emerald-400">
                      <span className="w-2.5 h-2.5 rounded-sm bg-emerald-400" /> RECOVERED OVERDUE
                    </span>
                  </div>
                </div>

                <div className="h-44 flex items-end gap-3 sm:gap-6 pt-4 border-b border-white/10 pb-2">
                  {[
                    { month: "Jan", direct: "60%", recovered: "18%", total: "$38,400" },
                    { month: "Feb", direct: "68%", recovered: "22%", total: "$42,100" },
                    { month: "Mar", direct: "74%", recovered: "26%", total: "$46,800" },
                    { month: "Apr", direct: "82%", recovered: "30%", total: "$51,200" },
                    { month: "May", direct: "90%", recovered: "34%", total: "$55,600" },
                    { month: "Jun", direct: "98%", recovered: "38%", total: "$61,400" },
                  ].map((item, idx) => (
                    <div key={idx} className="flex-1 flex flex-col items-center gap-2 group relative">
                      <div className="w-full flex items-end gap-1.5 h-36">
                        <div 
                          className="w-1/2 bg-[#7b39fc] rounded-t group-hover:brightness-125 transition-all"
                          style={{ height: item.direct }}
                        />
                        <div 
                          className="w-1/2 bg-emerald-400/80 rounded-t group-hover:brightness-125 transition-all"
                          style={{ height: item.recovered }}
                        />
                      </div>
                      <span className="text-[11px] font-mono text-white/60">{item.month}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* TAB 4: STAFF DISPATCH */}
          {activeTab === "staff" && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="p-4 rounded-xl bg-white/[0.02] border border-white/5 space-y-2">
                  <div className="flex items-center justify-between text-xs font-mono text-white/50">
                    <span>COACH ERIC</span>
                    <span className="text-emerald-400">ON DUTY</span>
                  </div>
                  <h5 className="font-manrope font-bold text-sm text-white">Floor Head & CrossFit Lead</h5>
                  <p className="text-[11px] text-white/40">Shift: 06:00 – 14:00 • 3 PT Sessions Logged</p>
                </div>

                <div className="p-4 rounded-xl bg-white/[0.02] border border-white/5 space-y-2">
                  <div className="flex items-center justify-between text-xs font-mono text-white/50">
                    <span>DESK 01 (ALEXIS)</span>
                    <span className="text-emerald-400">ON DUTY</span>
                  </div>
                  <h5 className="font-manrope font-bold text-sm text-white">Admissions & POS Terminal</h5>
                  <p className="text-[11px] text-white/40">Shift: 08:00 – 16:30 • 14 POS Orders Checked</p>
                </div>

                <div className="p-4 rounded-xl bg-white/[0.02] border border-white/5 space-y-2">
                  <div className="flex items-center justify-between text-xs font-mono text-white/50">
                    <span>GATE OVERRIDE</span>
                    <span className="text-[#a78bfa]">SECURED</span>
                  </div>
                  <h5 className="font-manrope font-bold text-sm text-white">Manual Pass Authorization</h5>
                  <p className="text-[11px] text-white/40">Requires Master Admin 2FA PIN</p>
                </div>
              </div>
            </div>
          )}

        </div>

      </section>

      {/* ================= 4. REVENUE CALCULATOR (Sleek 2-Column Bento from Image 2) ================= */}
      <section id="calculator" className="gsap-roi-container w-full max-w-[96%] xl:max-w-[1440px] mx-auto px-3 sm:px-6 py-24 border-t border-white/[0.08]">
        
        <div className="p-8 sm:p-14 rounded-3xl bg-[#0b0817] border border-white/[0.08] relative overflow-hidden shadow-2xl">
          <div className="gsap-glow-orb absolute top-0 right-0 w-96 h-96 bg-[#7b39fc]/10 blur-[130px] pointer-events-none rounded-full" />

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-center relative z-10">
            
            {/* Left Controls Column */}
            <div className="lg:col-span-7 space-y-8">
              <div>
                <div className="purple-glass rounded-[8px] px-3.5 py-1.5 inline-flex items-center gap-2 mb-4">
                  <span className="w-2 h-2 rounded-full bg-[#7b39fc] animate-pulse" />
                  <span className="font-cabin font-medium text-xs text-white uppercase tracking-wider">
                    PROFITABILITY OPTIMIZER
                  </span>
                </div>
                <h2 className="font-instrument text-4xl sm:text-6xl text-white tracking-tight leading-[1.08]">
                  Calculate your gym&apos;s economic lift
                </h2>
                <p className="font-inter text-white/60 text-base mt-3 max-w-xl">
                  See how much annual revenue your facility unlocks by eliminating tailgating, automating WhatsApp renewals, and activating member POS tabs.
                </p>
              </div>

              {/* Slider 1: Member Count */}
              <div className="space-y-3 bg-[#130d26] p-6 rounded-2xl border border-white/[0.08]">
                <div className="flex items-center justify-between">
                  <label htmlFor="member-count-range" className="font-manrope font-semibold text-sm text-white flex items-center gap-2.5">
                    <Users size={18} className="text-[#a78bfa]" />
                    <span>Active Gym Members</span>
                  </label>
                  <span className="font-mono font-bold text-lg text-white bg-black/40 px-3 py-1 rounded-lg border border-white/10">
                    {memberCount} Members
                  </span>
                </div>
                <input 
                  id="member-count-range"
                  type="range" 
                  min="100" 
                  max="2500" 
                  step="50"
                  value={memberCount} 
                  onChange={(e) => setMemberCount(Number(e.target.value))}
                  className="slider-sleek"
                />
                <div className="flex justify-between text-[11px] font-mono text-white/40">
                  <span>100</span>
                  <span>1,200</span>
                  <span>2,500+ Members</span>
                </div>
              </div>

              {/* Slider 2: Monthly Dues */}
              <div className="space-y-3 bg-[#130d26] p-6 rounded-2xl border border-white/[0.08]">
                <div className="flex items-center justify-between">
                  <label htmlFor="monthly-dues-range" className="font-manrope font-semibold text-sm text-white flex items-center gap-2.5">
                    <DollarSign size={18} className="text-[#a78bfa]" />
                    <span>Average Monthly Membership Fee</span>
                  </label>
                  <span className="font-mono font-bold text-lg text-white bg-black/40 px-3 py-1 rounded-lg border border-white/10">
                    ${monthlyDues} / mo
                  </span>
                </div>
                <input 
                  id="monthly-dues-range"
                  type="range" 
                  min="30" 
                  max="250" 
                  step="5"
                  value={monthlyDues} 
                  onChange={(e) => setMonthlyDues(Number(e.target.value))}
                  className="slider-sleek"
                />
                <div className="flex justify-between text-[11px] font-mono text-white/40">
                  <span>$30/mo</span>
                  <span>$140/mo</span>
                  <span>$250/mo</span>
                </div>
              </div>

              {/* Slider 3: Churn & Tailgating Leakage */}
              <div className="space-y-3 bg-[#130d26] p-6 rounded-2xl border border-white/[0.08]">
                <div className="flex items-center justify-between">
                  <label htmlFor="leakage-range" className="font-manrope font-semibold text-sm text-white flex items-center gap-2.5">
                    <TrendingUp size={18} className="text-[#a78bfa]" />
                    <span>Estimated Unpaid / Delayed Fees Before EZTRACK</span>
                  </label>
                  <span className="font-mono font-bold text-lg text-white bg-black/40 px-3 py-1 rounded-lg border border-white/10">
                    {leakageRate}% Leakage
                  </span>
                </div>
                <input 
                  id="leakage-range"
                  type="range" 
                  min="5" 
                  max="30" 
                  step="1"
                  value={leakageRate} 
                  onChange={(e) => setLeakageRate(Number(e.target.value))}
                  className="slider-sleek"
                />
                <div className="flex justify-between text-[11px] font-mono text-white/40">
                  <span>5% (Strict)</span>
                  <span>14% (Average)</span>
                  <span>30% (High Leakage)</span>
                </div>
              </div>

            </div>

            {/* Right Results Display Card (High-End from Image 2) */}
            <div className="lg:col-span-5 p-8 sm:p-10 rounded-2xl bg-[#140e29] border border-[#7b39fc]/40 shadow-2xl relative">
              <span className="font-mono text-xs text-[#a78bfa] uppercase tracking-wider block">
                PROJECTED ANNUAL NET VALUE GAIN
              </span>

              <div className="font-instrument text-5xl sm:text-6xl text-white tracking-tight my-4">
                +${calculatedRoi.totalNetValue.toLocaleString()}
                <span className="font-sans text-xs font-normal text-white/50 ml-2">/ year</span>
              </div>
              <p className="font-inter text-xs text-white/50 mb-6">
                Direct bottom-line revenue uplift calculated for your gym profile.
              </p>

              <div className="space-y-3.5 py-6 border-y border-white/10 font-manrope text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-white/60 flex items-center gap-2">
                    <ShieldCheck size={16} className="text-[#7b39fc]" />
                    Turnstile Recovered Entries:
                  </span>
                  <span className="font-bold text-[#a78bfa] font-mono">
                    +${calculatedRoi.turnstileRecovery.toLocaleString()}
                  </span>
                </div>

                <div className="flex items-center justify-between">
                  <span className="text-white/60 flex items-center gap-2">
                    <Send size={16} className="text-emerald-400" />
                    Automated WhatsApp Billing:
                  </span>
                  <span className="font-bold text-emerald-400 font-mono">
                    +${calculatedRoi.whatsappRecovery.toLocaleString()}
                  </span>
                </div>

                <div className="flex items-center justify-between">
                  <span className="text-white/60 flex items-center gap-2">
                    <ShoppingBag size={16} className="text-amber-400" />
                    Supplement POS Lift:
                  </span>
                  <span className="font-bold text-white font-mono">
                    +${calculatedRoi.supplementRevenueLift.toLocaleString()}
                  </span>
                </div>

                <div className="flex items-center justify-between pt-2">
                  <span className="text-white/50 text-xs">Staff Admin Hours Reclaimed:</span>
                  <span className="text-white font-mono text-xs font-semibold">
                    {calculatedRoi.hoursSavedPerMonth} hrs / month
                  </span>
                </div>
              </div>

              <Link 
                href="/Signup"
                className="mt-8 w-full py-4 bg-[#7b39fc] hover:bg-[#8f55fd] text-white font-cabin font-medium text-base rounded-xl transition-all flex items-center justify-center gap-2 shadow-xl shadow-[#7b39fc]/30 text-center cursor-pointer"
              >
                <span>Claim Your Recovered Revenue</span>
                <ArrowRight size={18} />
              </Link>
            </div>

          </div>

        </div>

      </section>

      {/* ================= 5. KEY METRICS SHOWCASE ================= */}
      <section className="w-full max-w-[96%] xl:max-w-[1440px] mx-auto px-3 sm:px-6 py-16">
        <div className="gsap-metric-grid grid grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-6">
          {[
            { metric: "99.99%", label: "Hardware Gate Uptime", sub: "Sub-second offline sync" },
            { metric: "0.18s", label: "Biometric Clearance", sub: "Fastest in the fitness industry" },
            { metric: "450+", label: "Active Gym Facilities", sub: "Across 14 countries" },
            { metric: "$42M+", label: "Annual Dues Processed", sub: "Zero lost invoices" },
          ].map((item, idx) => (
            <div key={idx} className="gsap-metric-card p-6 sm:p-8 rounded-2xl bg-[#0b0817] border border-white/[0.08] relative overflow-hidden">
              <div className="absolute top-0 inset-x-0 h-[2px] bg-gradient-to-r from-transparent via-[#7b39fc]/50 to-transparent" />
              <div className="font-instrument text-4xl sm:text-5xl text-white tracking-tight mb-2">
                {item.metric}
              </div>
              <div className="font-manrope font-bold text-sm text-white mb-1">
                {item.label}
              </div>
              <p className="font-inter text-xs text-white/50">
                {item.sub}
              </p>
            </div>
          ))}
        </div>
      </section>

      {/* ================= 6. REVIEWS & TESTIMONIALS ================= */}
      <section id="reviews" className="w-full max-w-[96%] xl:max-w-[1440px] mx-auto px-3 sm:px-6 py-24 border-t border-white/[0.08]">
        
        <div className="text-center max-w-3xl mx-auto mb-16">
          <div className="purple-glass rounded-[8px] px-3.5 py-1.5 inline-flex items-center gap-2 mb-4">
            <span className="w-2 h-2 rounded-full bg-[#7b39fc]" />
            <span className="font-cabin font-medium text-xs text-white uppercase tracking-wider">
              OPERATOR VALIDATION
            </span>
          </div>
          <h2 className="font-instrument text-4xl sm:text-6xl text-white tracking-tight">
            Trusted by 450+ gym owners <span className="italic font-normal px-1">and</span> fitness directors
          </h2>
          <p className="font-inter text-white/60 text-base mt-3">
            Here is what high-output commercial gyms and boutique studios say about switching to EZTRACK.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6 sm:gap-8">
          
          <div className="p-8 rounded-2xl bg-[#0b0817] border border-white/[0.08] flex flex-col justify-between">
            <div>
              <div className="flex items-center gap-1 text-amber-400 mb-5">
                {[...Array(5)].map((_, i) => (
                  <Star key={i} size={15} fill="currentColor" />
                ))}
              </div>
              <p className="font-inter text-white/80 text-sm leading-relaxed mb-6">
                &ldquo;Our front desk used to spend hours manually WhatsApp-ing members for renewal fees. With EZTRACK&apos;s automated reminders and turnstile sync, fee collection jumped by 32% in the first 60 days.&rdquo;
              </p>
            </div>
            <div className="pt-4 border-t border-white/5">
              <div className="font-manrope font-bold text-white text-sm">Vikram Mehta</div>
              <div className="font-inter text-xs text-white/50">Owner, Titan Strength & Conditioning</div>
            </div>
          </div>

          <div className="p-8 rounded-2xl bg-[#0f0b21] border border-[#7b39fc]/40 flex flex-col justify-between shadow-2xl relative">
            <div className="absolute top-0 right-8 px-3 py-0.5 rounded-b-lg bg-[#7b39fc] text-[10px] font-mono text-white">
              VERIFIED OPERATOR
            </div>
            <div>
              <div className="flex items-center gap-1 text-amber-400 mb-5">
                {[...Array(5)].map((_, i) => (
                  <Star key={i} size={15} fill="currentColor" />
                ))}
              </div>
              <p className="font-inter text-white/80 text-sm leading-relaxed mb-6">
                &ldquo;The supplement POS feature is incredible. Members just scan their phone pass and grab whey protein or drinks on their tab. Our pro-shop revenue increased by $1,800 a month with zero extra staff.&rdquo;
              </p>
            </div>
            <div className="pt-4 border-t border-white/5">
              <div className="font-manrope font-bold text-white text-sm">Marcus Chen</div>
              <div className="font-inter text-xs text-white/50">Director, Apex Fitness Hub</div>
            </div>
          </div>

          <div className="p-8 rounded-2xl bg-[#0b0817] border border-white/[0.08] flex flex-col justify-between">
            <div>
              <div className="flex items-center gap-1 text-amber-400 mb-5">
                {[...Array(5)].map((_, i) => (
                  <Star key={i} size={15} fill="currentColor" />
                ))}
              </div>
              <p className="font-inter text-white/80 text-sm leading-relaxed mb-6">
                &ldquo;We operate 3 branches and needed centralized attendance and finance reports. The multi-location sync in EZTRACK lets me review all daily collections and staff logs from my phone anywhere.&rdquo;
              </p>
            </div>
            <div className="pt-4 border-t border-white/5">
              <div className="font-manrope font-bold text-white text-sm">Sarah Jenkins</div>
              <div className="font-inter text-xs text-white/50">Co-Founder, MetroFlex Athletics</div>
            </div>
          </div>

        </div>

      </section>

      {/* ================= 7. PRICING & BILLING UI (From Image 2) ================= */}
      <section id="pricing" className="w-full max-w-[96%] xl:max-w-[1440px] mx-auto px-3 sm:px-6 py-24 border-t border-white/[0.08]">
        
        <div className="text-center max-w-3xl mx-auto mb-16">
          <div className="purple-glass rounded-[8px] px-3.5 py-1.5 inline-flex items-center gap-2 mb-4">
            <span className="w-2 h-2 rounded-full bg-[#7b39fc]" />
            <span className="font-cabin font-medium text-xs text-white uppercase tracking-wider">
              TRANSPARENT BILLING
            </span>
          </div>
          <h2 className="font-instrument text-4xl sm:text-6xl text-white tracking-tight">
            Predictable pricing for gyms of all sizes
          </h2>
          <p className="font-inter text-white/60 text-base mt-3 mb-8">
            No hardware royalties or setup surcharges. All tiers include automated daily backups.
          </p>

          {/* Monthly / Annual Toggle */}
          <div className="inline-flex items-center gap-2 p-1.5 rounded-xl bg-[#0f0b1e] border border-white/10">
            <button 
              onClick={() => setAnnualBilling(false)}
              className={`px-5 py-2 rounded-lg font-cabin text-xs sm:text-sm font-medium transition-all cursor-pointer ${
                !annualBilling ? "bg-white text-black font-semibold shadow" : "text-white/60 hover:text-white"
              }`}
            >
              Monthly Billing
            </button>
            <button 
              onClick={() => setAnnualBilling(true)}
              className={`px-5 py-2 rounded-lg font-cabin text-xs sm:text-sm font-medium transition-all flex items-center gap-2 cursor-pointer ${
                annualBilling ? "bg-[#7b39fc] text-white font-semibold shadow" : "text-white/60 hover:text-white"
              }`}
            >
              <span>Annual Billing</span>
              <span className="px-2 py-0.5 rounded bg-black/30 text-[10px] uppercase font-bold text-white">SAVE 20%</span>
            </button>
          </div>
        </div>

        {publicPlans ? (
          <div
            className={
              publicPlans.length === 1
                ? "grid grid-cols-1 max-w-md mx-auto gap-8 items-stretch"
                : publicPlans.length === 2
                  ? "grid grid-cols-1 md:grid-cols-2 max-w-4xl mx-auto gap-8 items-stretch"
                  : publicPlans.length === 4
                    ? "grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-8 items-stretch"
                    : "grid grid-cols-1 lg:grid-cols-3 gap-8 items-stretch"
            }
          >
            {publicPlans.map((plan) => {
              const isHighlighted = Boolean(plan.isHighlighted);
              const effectivePaise = annualBilling
                ? (plan.priceYearlyPaise != null
                    ? plan.priceYearlyPaise
                    : (plan.priceMonthlyPaise || 0) * 12)
                : (plan.priceMonthlyPaise || 0);
              const rupees = Number(((effectivePaise || 0) / 100).toFixed(2));
              const formattedPrice = `₹${rupees.toLocaleString("en-IN")}`;
              const periodLabel = annualBilling ? " / year" : " / month";

              const bullets = [
                plan.whatsappCreditsMonthly != null
                  ? `${Number(plan.whatsappCreditsMonthly).toLocaleString("en-IN")} WhatsApp credits / month`
                  : null,
                plan.maxMembers == null || plan.maxMembers === 0
                  ? "Unlimited Members"
                  : `Up to ${Number(plan.maxMembers).toLocaleString("en-IN")} Members`,
                plan.maxStaff == null || plan.maxStaff === 0
                  ? "Unlimited Staff"
                  : `Up to ${Number(plan.maxStaff).toLocaleString("en-IN")} Staff`,
                plan.maxBranches == null || plan.maxBranches === 0
                  ? "Unlimited Branches"
                  : `${Number(plan.maxBranches).toLocaleString("en-IN")} ${plan.maxBranches === 1 ? "Branch" : "Branches"}`,
                ...(Array.isArray(plan.features) ? plan.features : []),
              ].filter(Boolean);

              return (
                <div
                  key={plan.code || plan.name}
                  className={
                    isHighlighted
                      ? "gsap-pricing-card p-8 sm:p-9 rounded-2xl bg-[#120c2b] border-2 border-[#7b39fc] flex flex-col justify-between relative shadow-2xl purple-glow-box"
                      : "gsap-pricing-card p-8 sm:p-9 rounded-2xl bg-[#0b0817] border border-white/[0.08] hover:border-white/20 transition-all flex flex-col justify-between"
                  }
                >
                  {isHighlighted && (
                    <div className="absolute -top-3.5 left-1/2 -translate-x-1/2 px-4 py-1 rounded-full bg-[#7b39fc] text-white font-cabin font-semibold text-[11px] uppercase tracking-wider shadow-lg">
                      RECOMMENDED FOR OPERATORS
                    </div>
                  )}

                  <div>
                    <span
                      className={`font-mono text-xs uppercase tracking-wider ${
                        isHighlighted ? "text-[#a78bfa]" : "text-white/40"
                      }`}
                    >
                      {plan.code || "PLAN"}
                    </span>
                    <h3 className="font-manrope font-bold text-2xl text-white mt-2">
                      {plan.name}
                    </h3>
                    {plan.description && (
                      <p
                        className={`font-inter text-xs mt-1 mb-6 ${
                          isHighlighted ? "text-white/60" : "text-white/50"
                        }`}
                      >
                        {plan.description}
                      </p>
                    )}

                    <div className="font-manrope mb-2">
                      <span className="text-5xl font-extrabold text-white">
                        {formattedPrice}
                      </span>
                      <span
                        className={`text-xs ${
                          isHighlighted ? "text-white/50" : "text-white/40"
                        }`}
                      >
                        {periodLabel}
                      </span>
                    </div>

                    <p className="font-inter text-xs text-[#a78bfa] mb-6">
                      Free {trialDays}-day trial
                    </p>

                    <ul
                      className={`space-y-3.5 font-manrope text-sm border-t border-white/10 pt-6 ${
                        isHighlighted ? "text-white/90" : "text-white/80"
                      }`}
                    >
                      {bullets.map((item, bIdx) => (
                        <li key={bIdx} className="flex items-center gap-2.5">
                          <Check
                            size={16}
                            className={`shrink-0 ${
                              isHighlighted ? "text-[#a78bfa]" : "text-[#7b39fc]"
                            }`}
                          />
                          <span>{item}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <Link
                    href="/Signup"
                    className={
                      isHighlighted
                        ? "mt-8 w-full py-3.5 bg-[#7b39fc] hover:bg-[#8f55fd] text-white font-cabin font-semibold text-sm text-center rounded-xl transition-colors block shadow-lg shadow-[#7b39fc]/30"
                        : "mt-8 w-full py-3.5 bg-white/5 hover:bg-white/15 text-white font-cabin font-medium text-sm text-center rounded-xl transition-colors block border border-white/10"
                    }
                  >
                    Start {trialDays}-Day Free Trial
                  </Link>
                </div>
              );
            })}
          </div>
        ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 items-stretch">
          
          {/* Tier 1: Starter */}
          <div className="gsap-pricing-card p-8 sm:p-9 rounded-2xl bg-[#0b0817] border border-white/[0.08] hover:border-white/20 transition-all flex flex-col justify-between">
            <div>
              <span className="font-mono text-xs text-white/40 uppercase tracking-wider">BOUTIQUE CLUBS</span>
              <h3 className="font-manrope font-bold text-2xl text-white mt-2">Starter Club</h3>
              <p className="font-inter text-xs text-white/50 mt-1 mb-6">For single-location gyms and personal training studios.</p>
              
              <div className="font-manrope mb-6">
                <span className="text-5xl font-extrabold text-white">${annualBilling ? "39" : "49"}</span>
                <span className="text-xs text-white/40"> / month</span>
              </div>

              <ul className="space-y-3.5 font-manrope text-sm text-white/80 border-t border-white/10 pt-6">
                <li className="flex items-center gap-2.5">
                  <Check size={16} className="text-[#7b39fc]" />
                  <span>Up to 250 Active Members</span>
                </li>
                <li className="flex items-center gap-2.5">
                  <Check size={16} className="text-[#7b39fc]" />
                  <span>Digital Admissions & Invoicing</span>
                </li>
                <li className="flex items-center gap-2.5">
                  <Check size={16} className="text-[#7b39fc]" />
                  <span>Dynamic QR Member Passes</span>
                </li>
                <li className="flex items-center gap-2.5">
                  <Check size={16} className="text-[#7b39fc]" />
                  <span>WhatsApp Fee Reminders</span>
                </li>
              </ul>
            </div>

            <Link 
              href="/Signup" 
              className="mt-8 w-full py-3.5 bg-white/5 hover:bg-white/15 text-white font-cabin font-medium text-sm text-center rounded-xl transition-colors block border border-white/10"
            >
              Start 14-Day Free Trial
            </Link>
          </div>

          {/* Tier 2: Performance Pro (Featured from Image 2) */}
          <div className="gsap-pricing-card p-8 sm:p-9 rounded-2xl bg-[#120c2b] border-2 border-[#7b39fc] flex flex-col justify-between relative shadow-2xl purple-glow-box">
            <div className="absolute -top-3.5 left-1/2 -translate-x-1/2 px-4 py-1 rounded-full bg-[#7b39fc] text-white font-cabin font-semibold text-[11px] uppercase tracking-wider shadow-lg">
              RECOMMENDED FOR OPERATORS
            </div>

            <div>
              <span className="font-mono text-xs text-[#a78bfa] uppercase tracking-wider">COMMERCIAL FITNESS</span>
              <h3 className="font-manrope font-bold text-2xl text-white mt-2">Performance Pro</h3>
              <p className="font-inter text-xs text-white/60 mt-1 mb-6">For busy gyms with turnstiles, classes, and supplement sales.</p>
              
              <div className="font-manrope mb-6">
                <span className="text-5xl font-extrabold text-white">${annualBilling ? "79" : "99"}</span>
                <span className="text-xs text-white/50"> / month</span>
              </div>

              <ul className="space-y-3.5 font-manrope text-sm text-white/90 border-t border-white/10 pt-6">
                <li className="flex items-center gap-2.5">
                  <Check size={16} className="text-[#a78bfa]" />
                  <span>Up to 1,000 Active Members</span>
                </li>
                <li className="flex items-center gap-2.5">
                  <Check size={16} className="text-[#a78bfa]" />
                  <span>Biometric & Turnstile Gate Sync</span>
                </li>
                <li className="flex items-center gap-2.5">
                  <Check size={16} className="text-[#a78bfa]" />
                  <span>Supplement POS with Barcode Support</span>
                </li>
                <li className="flex items-center gap-2.5">
                  <Check size={16} className="text-[#a78bfa]" />
                  <span>Automated WhatsApp Dues Recovery</span>
                </li>
                <li className="flex items-center gap-2.5">
                  <Check size={16} className="text-[#a78bfa]" />
                  <span>Staff Roles & Tamper-Proof Audit Logs</span>
                </li>
              </ul>
            </div>

            <Link 
              href="/Signup" 
              className="mt-8 w-full py-3.5 bg-[#7b39fc] hover:bg-[#8f55fd] text-white font-cabin font-semibold text-sm text-center rounded-xl transition-colors block shadow-lg shadow-[#7b39fc]/30"
            >
              Get Started Now
            </Link>
          </div>

          {/* Tier 3: Enterprise */}
          <div className="gsap-pricing-card p-8 sm:p-9 rounded-2xl bg-[#0b0817] border border-white/[0.08] hover:border-white/20 transition-all flex flex-col justify-between">
            <div>
              <span className="font-mono text-xs text-white/40 uppercase tracking-wider">MULTI-LOCATION GYMS</span>
              <h3 className="font-manrope font-bold text-2xl text-white mt-2">Enterprise Multi-Gym</h3>
              <p className="font-inter text-xs text-white/50 mt-1 mb-6">For multi-branch fitness franchises requiring unified central reporting.</p>
              
              <div className="font-manrope mb-6">
                <span className="text-5xl font-extrabold text-white">${annualBilling ? "149" : "189"}</span>
                <span className="text-xs text-white/40"> / month</span>
              </div>

              <ul className="space-y-3.5 font-manrope text-sm text-white/80 border-t border-white/10 pt-6">
                <li className="flex items-center gap-2.5">
                  <Check size={16} className="text-[#7b39fc]" />
                  <span>Unlimited Members & Turnstiles</span>
                </li>
                <li className="flex items-center gap-2.5">
                  <Check size={16} className="text-[#7b39fc]" />
                  <span>Multi-Branch Master Command Center</span>
                </li>
                <li className="flex items-center gap-2.5">
                  <Check size={16} className="text-[#7b39fc]" />
                  <span>Custom Hardware Webhooks & REST API</span>
                </li>
                <li className="flex items-center gap-2.5">
                  <Check size={16} className="text-[#7b39fc]" />
                  <span>Dedicated Account Manager & 24/7 SLA</span>
                </li>
              </ul>
            </div>

            <Link 
              href="/Signup" 
              className="mt-8 w-full py-3.5 bg-white/5 hover:bg-white/15 text-white font-cabin font-medium text-sm text-center rounded-xl transition-colors block border border-white/10"
            >
              Contact Enterprise Sales
            </Link>
          </div>

        </div>
        )}

      </section>

      {/* ================= 8. FAQ ACCORDION ================= */}
      <section id="faq" className="gsap-faq-container w-full max-w-[96%] xl:max-w-[1440px] mx-auto px-3 sm:px-6 py-24 border-t border-white/[0.08]">
        <div className="max-w-3xl mx-auto">
          
          <div className="text-center mb-14">
            <div className="purple-glass rounded-[8px] px-3.5 py-1.5 inline-flex items-center gap-2 mb-4">
              <HelpCircle size={14} className="text-[#a78bfa]" />
              <span className="font-cabin font-medium text-xs text-white uppercase tracking-wider">
                COMMON QUESTIONS
              </span>
            </div>
            <h2 className="font-instrument text-4xl sm:text-5xl text-white tracking-tight">
              Hardware & Integration Answers
            </h2>
            <p className="font-inter text-white/60 text-sm mt-2">
              Everything you need to know about setting up turnstiles, WhatsApp, and data migration.
            </p>
          </div>

          <div className="space-y-4">
            {faqs.map((faq, idx) => (
              <div 
                key={idx} 
                className="rounded-2xl bg-[#0b0817] border border-white/[0.08] overflow-hidden transition-all"
              >
                <button
                  onClick={() => setOpenFaq(openFaq === idx ? -1 : idx)}
                  className="w-full p-6 text-left flex items-center justify-between gap-4 cursor-pointer"
                >
                  <span className="font-manrope font-bold text-base text-white">
                    {faq.q}
                  </span>
                  <span className="w-7 h-7 rounded-full bg-white/5 flex items-center justify-center text-white/60 shrink-0">
                    {openFaq === idx ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                  </span>
                </button>

                {openFaq === idx && (
                  <div className="px-6 pb-6 text-sm text-white/70 font-inter leading-relaxed border-t border-white/5 pt-4">
                    {faq.a}
                  </div>
                )}
              </div>
            ))}
          </div>

        </div>
      </section>

      {/* ================= 9. PRE-FOOTER FINAL CTA ================= */}
      <section className="w-full max-w-[96%] xl:max-w-[1440px] mx-auto px-3 sm:px-6 py-20">
        <div className="rounded-3xl bg-gradient-to-br from-[#1b1238] via-[#100b24] to-[#080512] border border-[#7b39fc]/30 p-10 sm:p-16 text-center relative overflow-hidden shadow-2xl">
          <div className="absolute -top-24 left-1/2 -translate-x-1/2 w-96 h-96 bg-[#7b39fc]/20 blur-[130px] rounded-full pointer-events-none" />
          
          <div className="relative z-10 max-w-2xl mx-auto space-y-6">
            <h2 className="font-instrument text-4xl sm:text-6xl text-white tracking-tight leading-[1.08]">
              Ready to automate your gym operations?
            </h2>
            <p className="font-inter text-white/70 text-base">
              Join 450+ fitness facility directors scaling admissions, turnstile access, and pro-shop sales with EZTRACK v3.2.
            </p>
            <div className="flex flex-col sm:flex-row items-center justify-center gap-4 pt-4">
              <Link
                href="/Signup"
                className="w-full sm:w-auto px-8 py-4 rounded-xl bg-[#7b39fc] hover:bg-[#8f55fd] text-white font-cabin font-medium text-base shadow-xl shadow-[#7b39fc]/30 transition-all text-center"
              >
                Start 14-Day Free Trial
              </Link>
              <a
                href="#demo"
                className="w-full sm:w-auto px-8 py-4 rounded-xl bg-white/5 hover:bg-white/10 text-white font-cabin font-medium text-base border border-white/10 transition-all text-center"
              >
                Explore Live Demo
              </a>
            </div>
          </div>
        </div>
      </section>

      {/* ================= 10. SLEEK FOOTER ================= */}
      <footer id="contact" className="w-full border-t border-white/[0.08] bg-[#07050f] pt-16 pb-12">
        <div className="w-full max-w-[96%] xl:max-w-[1440px] mx-auto px-3 sm:px-6">
          
          <div className="grid grid-cols-1 md:grid-cols-4 gap-10 pb-12 border-b border-white/[0.08] font-manrope text-sm">
            
            <div className="md:col-span-2 space-y-4">
              <div className="flex items-center gap-3">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                  <path 
                    d="M1.04356 6.35771L13.6437 0.666504L22.9564 5.87522L20.3564 18.1248L10.7436 23.3335L1.04356 18.1248L1.04356 6.35771Z" 
                    fill="#7b39fc" 
                  />
                </svg>
                <span className="font-bold text-xl text-white">EZTRACK</span>
              </div>
              <p className="font-inter text-white/60 max-w-sm text-sm">
                Next-generation gym management software built for high-output fitness facilities, turnstile hardware automation, and supplement billing.
              </p>
              <div className="flex items-center gap-2 text-xs text-white/50 font-mono">
                <span className="w-2 h-2 rounded-full bg-emerald-400" />
                <span>SYSTEM STATUS: NORMAL (UPTIME 99.99%)</span>
              </div>
            </div>

            <div>
              <h5 className="font-bold text-white uppercase text-xs tracking-wider mb-4 font-mono">PLATFORM</h5>
              <ul className="space-y-2.5 text-white/60 text-sm">
                <li><a href="#services" className="hover:text-white transition-colors">Capabilities</a></li>
                <li><a href="#demo" className="hover:text-white transition-colors">Live Console</a></li>
                <li><a href="#calculator" className="hover:text-white transition-colors">ROI Calculator</a></li>
                <li><a href="#pricing" className="hover:text-white transition-colors">Pricing Matrix</a></li>
                <li><a href="#faq" className="hover:text-white transition-colors">Hardware FAQ</a></li>
                <li><Link href="/privacy" className="hover:text-white text-[#a78bfa] transition-colors">Privacy Policy</Link></li>
              </ul>
            </div>

            <div>
              <h5 className="font-bold text-white uppercase text-xs tracking-wider mb-4 font-mono">SECURITY & PROTOCOLS</h5>
              <ul className="space-y-2.5 text-white/60 text-sm">
                <li><span>256-Bit SSL Encrypted</span></li>
                <li><span>Offline Hardware Cache</span></li>
                <li><span>Automated Daily Backups</span></li>
                <li><span>ISO 27001 Cloud Infrastructure</span></li>
              </ul>
            </div>

          </div>

          <div className="pt-8 flex flex-col sm:flex-row items-center justify-between text-xs font-mono text-white/40 gap-4">
            <div>
              © 2026 EZTRACK Technologies. All rights reserved.
            </div>
            <div className="flex items-center gap-6">
              <Link href="/privacy" className="hover:text-white transition-colors cursor-pointer">Privacy Policy</Link>
              <Link href="/about" className="hover:text-white transition-colors cursor-pointer">About</Link>
              <span className="text-[#a78bfa]">v3.2.0</span>
            </div>
          </div>

        </div>
      </footer>

    </div>
  );
}