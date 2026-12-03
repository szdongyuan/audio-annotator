import { fireEvent, screen, within } from '@testing-library/react';

export function chooseFlatScope(path?: string) {
  fireEvent.click(screen.getByRole('button', { name: '平铺显示范围' }));
  const picker = within(screen.getByRole('dialog', { name: '选择平铺范围' }));
  if (path) fireEvent.change(picker.getByRole('combobox', { name: '搜索平铺范围' }), { target: { value: path } });
  fireEvent.click(picker.getByRole('button', { name: path ?? '全部音频' }));
}
