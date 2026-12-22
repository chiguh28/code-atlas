#include "device.h"

/* モータの出力値 */
uint8_t g_duty; // デューティ比
uint8_t *g_unset_ptr;

void motor_set(uint8_t duty)
{
    uint8_t *p = &g_duty;
    *p = duty;          /* ポインタ経由の書き込み */
    *g_unset_ptr = duty;
    PORTB = duty;
}
