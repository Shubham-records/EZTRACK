import React, { useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet, Keyboard } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation } from '@react-navigation/native';
import { useTheme } from '../context/ThemeContext';
import { colors } from '../theme/colors';

export const SEARCH_CATEGORIES = ['Member', 'Protein', 'Invoice', 'Expense'];

/**
 * Global search (mirrors the web header search): type a term, pick a category,
 * then SearchResults runs the query. Staff cannot see Protein/Invoice by role;
 * pass `categories` to restrict.
 */
export default function GlobalSearchBar({ categories = SEARCH_CATEGORIES, navigation: navProp, style }) {
  const { theme } = useTheme();
  const hookNav = useNavigation();
  const navigation = navProp || hookNav;
  const [term, setTerm] = useState('');

  const run = (category) => {
    const t = term.trim();
    if (!t) return;
    Keyboard.dismiss();
    navigation.navigate('SearchResults', { term: t, category });
  };

  return (
    <View style={style} testID="global-search-bar">
      <View style={[styles.box, { backgroundColor: theme.colors.inputBg, borderColor: theme.colors.border }]}>
        <Ionicons name="search" size={18} color={theme.colors.textDim} />
        <TextInput
          testID="global-search-input"
          value={term}
          onChangeText={setTerm}
          placeholder="Search..."
          placeholderTextColor={theme.colors.textDim}
          style={[styles.input, { color: theme.colors.text }]}
          returnKeyType="search"
          onSubmitEditing={() => run(categories[0])}
          autoCapitalize="none"
          autoCorrect={false}
        />
        {term ? (
          <TouchableOpacity testID="global-search-clear" onPress={() => setTerm('')} hitSlop={8}>
            <Ionicons name="close-circle" size={18} color={theme.colors.textDim} />
          </TouchableOpacity>
        ) : null}
      </View>
      {term.trim() ? (
        <View style={[styles.dropdown, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]} testID="global-search-categories">
          {categories.map((cat) => (
            <TouchableOpacity key={cat} testID={`global-search-cat-${cat.toLowerCase()}`} style={styles.item} onPress={() => run(cat)}>
              <Text style={{ color: colors.primary, fontWeight: '600', fontSize: 13 }}>Search {cat} for:</Text>
              <Text style={{ color: theme.colors.text, fontWeight: '700', fontStyle: 'italic', marginLeft: 6, flex: 1 }} numberOfLines={1}>
                "{term.trim()}"
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, height: 44 },
  input: { flex: 1, marginLeft: 8, fontSize: 14, paddingVertical: 0 },
  dropdown: { borderWidth: 1, borderRadius: 12, marginTop: 6, overflow: 'hidden' },
  item: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 12 },
});
