import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../context/ThemeContext';
import Header from '../../components/Header';
import Input from '../../components/Input';
import MobileDrawer from '../../components/MobileDrawer';
import { colors } from '../../theme/colors';

export default function BmiCalculatorScreen({ navigation }) {
  const { theme } = useTheme();

  const [unit, setUnit] = useState('metric'); // 'metric' (cm, kg) | 'imperial' (in, lbs)
  const [gender, setGender] = useState('male'); // 'male' | 'female'
  const [age, setAge] = useState('25');
  const [height, setHeight] = useState('175');
  const [weight, setWeight] = useState('72');
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  // Calculation results
  const [bmi, setBmi] = useState(null);
  const [bmiCategory, setBmiCategory] = useState('');
  const [calories, setCalories] = useState({ low: 0, maintenance: 0, high: 0 });

  useEffect(() => {
    calculateBmi();
  }, [height, weight, unit, age, gender]);

  const calculateBmi = () => {
    const numWeight = parseFloat(weight);
    const numHeight = parseFloat(height);
    const numAge = parseInt(age, 10) || 25;

    if (!numWeight || !numHeight || numHeight <= 0) {
      setBmi(null);
      return;
    }

    const weightKg = unit === 'metric' ? numWeight : numWeight / 2.205;
    const heightM = unit === 'metric' ? numHeight / 100 : numHeight * 0.0254;

    const val = weightKg / (heightM * heightM);
    const rounded = parseFloat(val.toFixed(1));
    setBmi(rounded);

    if (rounded < 18.5) setBmiCategory('Underweight');
    else if (rounded < 25) setBmiCategory('Normal');
    else if (rounded < 30) setBmiCategory('Overweight');
    else setBmiCategory('Obese');

    // BMR Calculation (Mifflin-St Jeor Formula)
    const bmr =
      gender === 'male'
        ? 10 * weightKg + 6.25 * (heightM * 100) - 5 * numAge + 5
        : 10 * weightKg + 6.25 * (heightM * 100) - 5 * numAge - 161;

    setCalories({
      low: Math.round(bmr * 1.2 - 500),
      maintenance: Math.round(bmr * 1.2),
      high: Math.round(bmr * 1.2 + 500),
    });
  };

  const handleUnitToggle = (newUnit) => {
    if (unit === newUnit) return;
    setUnit(newUnit);
    const numH = parseFloat(height) || 0;
    const numW = parseFloat(weight) || 0;

    if (newUnit === 'imperial') {
      setHeight(String(Math.round(numH / 2.54)));
      setWeight(String(Math.round(numW * 2.205)));
    } else {
      setHeight(String(Math.round(numH * 2.54)));
      setWeight(String(Math.round(numW / 2.205)));
    }
  };

  const getCategoryColor = () => {
    switch (bmiCategory) {
      case 'Normal':
        return colors.success;
      case 'Overweight':
        return colors.warning;
      case 'Obese':
      case 'Underweight':
        return colors.danger;
      default:
        return colors.primary;
    }
  };

  const catColor = getCategoryColor();

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header
        title="BMI & Diet"
        onOpenDrawer={() => setIsDrawerOpen(true)}
      />

      <MobileDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        navigation={navigation}
        currentRoute="BmiCalculator"
      />

      <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
        {/* Unit & Gender Controls */}
        <View style={styles.topControlsRow}>
          {/* Unit Toggle */}
          <View style={[styles.toggleContainer, { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border }]}>
            <TouchableOpacity
              onPress={() => handleUnitToggle('metric')}
              style={[styles.toggleBtn, unit === 'metric' && { backgroundColor: colors.primary }]}
            >
              <Text style={[styles.toggleText, { color: unit === 'metric' ? '#fff' : theme.colors.textMuted }]}>
                Metric (kg/cm)
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => handleUnitToggle('imperial')}
              style={[styles.toggleBtn, unit === 'imperial' && { backgroundColor: colors.primary }]}
            >
              <Text style={[styles.toggleText, { color: unit === 'imperial' ? '#fff' : theme.colors.textMuted }]}>
                Imperial (lbs/in)
              </Text>
            </TouchableOpacity>
          </View>

          {/* Gender Toggle */}
          <View style={[styles.toggleContainer, { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border }]}>
            <TouchableOpacity
              onPress={() => setGender('male')}
              style={[styles.toggleBtn, gender === 'male' && { backgroundColor: colors.primary }]}
            >
              <Ionicons name="male" size={16} color={gender === 'male' ? '#fff' : theme.colors.textMuted} />
              <Text style={[styles.toggleText, { color: gender === 'male' ? '#fff' : theme.colors.textMuted, marginLeft: 4 }]}>
                Male
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => setGender('female')}
              style={[styles.toggleBtn, gender === 'female' && { backgroundColor: colors.primary }]}
            >
              <Ionicons name="female" size={16} color={gender === 'female' ? '#fff' : theme.colors.textMuted} />
              <Text style={[styles.toggleText, { color: gender === 'female' ? '#fff' : theme.colors.textMuted, marginLeft: 4 }]}>
                Female
              </Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* Inputs Card */}
        <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
          <Text style={[styles.cardTitle, { color: theme.colors.text }]}>Body Measurements</Text>

          <View style={styles.twoCol}>
            <Input
              label={`Height (${unit === 'metric' ? 'cm' : 'inches'})`}
              placeholder={unit === 'metric' ? '175' : '69'}
              keyboardType="numeric"
              value={height}
              onChangeText={setHeight}
              containerStyle={{ flex: 1, marginRight: 8 }}
            />
            <Input
              label={`Weight (${unit === 'metric' ? 'kg' : 'lbs'})`}
              placeholder={unit === 'metric' ? '70' : '154'}
              keyboardType="numeric"
              value={weight}
              onChangeText={setWeight}
              containerStyle={{ flex: 1 }}
            />
          </View>

          <Input
            label="Age (Years)"
            placeholder="25"
            keyboardType="numeric"
            value={age}
            onChangeText={setAge}
          />
        </View>

        {/* BMI Results Card */}
        {bmi && (
          <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
            <Text style={[styles.cardTitle, { color: theme.colors.text }]}>Your Body Mass Index</Text>

            <View style={styles.bmiDisplayRow}>
              <View>
                <Text style={[styles.bmiNumber, { color: catColor }]}>{bmi}</Text>
                <View style={[styles.categoryPill, { backgroundColor: `${catColor}20`, borderColor: catColor }]}>
                  <Text style={[styles.categoryText, { color: catColor }]}>{bmiCategory}</Text>
                </View>
              </View>

              <View style={styles.bmiScaleReference}>
                <Text style={[styles.scaleText, { color: theme.colors.textDim }]}>Normal: 18.5 – 24.9</Text>
                <Text style={[styles.scaleText, { color: theme.colors.textDim }]}>Overweight: 25 – 29.9</Text>
                <Text style={[styles.scaleText, { color: theme.colors.textDim }]}>Obese: ≥ 30</Text>
              </View>
            </View>

            <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />

            {/* Caloric Breakdown */}
            <Text style={[styles.calorieTitle, { color: theme.colors.text }]}>Daily Calorie Estimates</Text>
            <View style={styles.calorieGrid}>
              <View style={[styles.calCard, { backgroundColor: theme.colors.surfaceElevated }]}>
                <Ionicons name="flame-outline" size={20} color={colors.info} />
                <Text style={[styles.calVal, { color: theme.colors.text }]}>{calories.low}</Text>
                <Text style={[styles.calLabel, { color: theme.colors.textDim }]}>Fat Loss</Text>
              </View>

              <View style={[styles.calCard, { backgroundColor: `${colors.primary}15`, borderColor: colors.primary, borderWidth: 1 }]}>
                <Ionicons name="fitness-outline" size={20} color={colors.primary} />
                <Text style={[styles.calVal, { color: colors.primary }]}>{calories.maintenance}</Text>
                <Text style={[styles.calLabel, { color: colors.primary }]}>Maintain</Text>
              </View>

              <View style={[styles.calCard, { backgroundColor: theme.colors.surfaceElevated }]}>
                <Ionicons name="barbell-outline" size={20} color={colors.success} />
                <Text style={[styles.calVal, { color: theme.colors.text }]}>{calories.high}</Text>
                <Text style={[styles.calLabel, { color: theme.colors.textDim }]}>Muscle Gain</Text>
              </View>
            </View>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollContent: {
    padding: 16,
    gap: 16,
  },
  topControlsRow: {
    gap: 10,
  },
  toggleContainer: {
    flexDirection: 'row',
    borderRadius: 12,
    borderWidth: 1,
    padding: 4,
  },
  toggleBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    borderRadius: 8,
  },
  toggleText: {
    fontSize: 12,
    fontWeight: '600',
  },
  card: {
    borderRadius: 16,
    padding: 18,
    borderWidth: 1,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 6,
    elevation: 3,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
    marginBottom: 16,
  },
  twoCol: {
    flexDirection: 'row',
  },
  bmiDisplayRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  bmiNumber: {
    fontSize: 48,
    fontWeight: '900',
    letterSpacing: -1,
  },
  categoryPill: {
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 9999,
    borderWidth: 1,
    alignSelf: 'flex-start',
    marginTop: 4,
  },
  categoryText: {
    fontSize: 12,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  bmiScaleReference: {
    gap: 4,
  },
  scaleText: {
    fontSize: 12,
    fontWeight: '500',
  },
  divider: {
    height: 1,
    marginVertical: 18,
  },
  calorieTitle: {
    fontSize: 14,
    fontWeight: '700',
    marginBottom: 12,
  },
  calorieGrid: {
    flexDirection: 'row',
    gap: 10,
  },
  calCard: {
    flex: 1,
    padding: 12,
    borderRadius: 12,
    alignItems: 'center',
  },
  calVal: {
    fontSize: 18,
    fontWeight: '800',
    marginTop: 6,
  },
  calLabel: {
    fontSize: 11,
    fontWeight: '600',
    marginTop: 2,
    textTransform: 'uppercase',
  },
});
