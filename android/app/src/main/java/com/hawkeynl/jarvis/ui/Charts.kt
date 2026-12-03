package com.hawkeynl.jarvis.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.hawkeynl.jarvis.network.Bar
import com.hawkeynl.jarvis.network.chartNumber
import com.hawkeynl.jarvis.network.chartTime
import com.hawkeynl.jarvis.network.formatDecimal
import com.hawkeynl.jarvis.network.formatPrice
import com.hawkeynl.jarvis.network.movingAverage
import kotlin.math.abs

// Canvas charts shared by the screens. No animation; each chart has a spoken summary and
// shows its values as text on request, so nothing depends on colour or the drawing alone.

/** A progress bar (desktop td-meter), clamped; [mark] draws the target. Decorative: the
 *  numbers next to it carry the meaning. */
@Composable
internal fun Meter(percent: Double, mark: Double? = null, over: Boolean = false) {
    val c = JvTheme.colors
    Box(Modifier.fillMaxWidth().height(8.dp).clip(JvShapes.pill).background(c.bgSunken)) {
        Box(Modifier.fillMaxWidth((percent.coerceIn(0.0, 100.0) / 100).toFloat()).fillMaxHeight().background(if (over) c.negativeSolid else c.accentSolid))
        mark?.let { m ->
            Canvas(Modifier.fillMaxSize()) {
                val x = size.width * (m.coerceIn(0.0, 100.0) / 100).toFloat()
                drawLine(c.textPrimary, Offset(x, 0f), Offset(x, size.height), strokeWidth = 2.dp.toPx())
            }
        }
    }
}

/** The chart's numbers, computed once per input: decimal strings become doubles only here
 *  (NaN where a value is missing). The guards keep only bars with readable prices. */
private class ChartData(bars: List<Bar>, candle: Boolean, ma: List<Int>, volume: Boolean) {
    val size = bars.size
    val open = DoubleArray(size) { chartNumber(bars[it].o) ?: Double.NaN }
    val high = DoubleArray(size) { chartNumber(bars[it].h) ?: Double.NaN }
    val low = DoubleArray(size) { chartNumber(bars[it].l) ?: Double.NaN }
    val close = DoubleArray(size) { chartNumber(bars[it].c) ?: Double.NaN }
    val volumes = if (volume) DoubleArray(size) { chartNumber(bars[it].v) ?: Double.NaN } else null
    val maxVolume = volumes?.filter { !it.isNaN() }?.maxOrNull()?.takeIf { it > 0 }
    val averages = ma.map { n -> n to movingAverage(close.toList(), n).map { it ?: Double.NaN }.toDoubleArray() }
    private val drawn = (if (candle) high.asList() + low.asList() else close.asList()) + averages.flatMap { it.second.asList() }
    val top = drawn.filter { !it.isNaN() }.maxOrNull()
    val bottom = drawn.filter { !it.isNaN() }.minOrNull()
    /** Indexes of the highest high and the lowest low, for the spoken summary. */
    val highest = high.indices.maxByOrNull { if (high[it].isNaN()) Double.NEGATIVE_INFINITY else high[it] }
    val lowest = low.indices.minByOrNull { if (low[it].isNaN()) Double.POSITIVE_INFINITY else low[it] }
}

/** A price or value chart drawn on a Canvas: a line with its area, or candles (wick low–high,
 *  body open–close), moving averages and volume along the bottom. The values table and the
 *  spoken summary show the original strings; with [valuesTable] false the caller shows its own. */
@Composable
internal fun PriceChart(
    bars: List<Bar>, currency: String, label: String, height: Int = 300, candle: Boolean = false, ma: List<Int> = emptyList(), volume: Boolean = false,
    valuesTable: Boolean = true,
) {
    val c = JvTheme.colors
    var table by rememberSaveable { mutableStateOf(false) }
    val d = remember(bars, candle, ma, volume) { ChartData(bars, candle, ma, volume) }
    val summary = remember(bars, label, currency) {
        listOfNotNull(
            label, bars.lastOrNull()?.let { "last ${formatPrice(it.c, currency)}" },
            d.highest?.let { "high ${formatPrice(bars[it].h, currency)}" }, d.lowest?.let { "low ${formatPrice(bars[it].l, currency)}" },
        ).joinToString(", ")
    }
    Canvas(Modifier.fillMaxWidth().height(height.dp).semantics { contentDescription = summary }) {
        val high = d.top ?: return@Canvas
        val low = d.bottom ?: return@Canvas
        val volumeBand = if (d.volumes != null) size.height * 0.25f else 0f
        val plot = size.height - volumeBand
        val pad = if (high == low) maxOf(1.0, high * 0.01) else (high - low) * 0.05
        val top = high + pad
        val span = (top - (low - pad)).toFloat()
        val slot = size.width / d.size
        fun x(i: Int) = slot * (i + 0.5f)
        fun y(v: Double) = ((top - v) / span * plot).toFloat()

        for (g in 1..3) drawLine(c.separator, Offset(0f, plot * g / 4), Offset(size.width, plot * g / 4), strokeWidth = 1f)

        val maxVol = d.maxVolume
        if (d.volumes != null && maxVol != null) {
            for (i in 0 until d.size) {
                val v = d.volumes[i]
                if (v.isNaN()) continue
                val h = (v / maxVol * volumeBand).toFloat()
                drawRect(if (d.close[i] >= d.open[i]) c.borderStrong else c.border, Offset(x(i) - slot * 0.35f, size.height - h), Size(slot * 0.7f, h))
            }
        }

        if (candle) {
            for (i in 0 until d.size) {
                val o = d.open[i]
                val cl = d.close[i]
                val color = if (o.isNaN() || cl.isNaN()) c.borderStrong else if (cl >= o) c.positiveSolid else c.negativeSolid
                if (!d.high[i].isNaN() && !d.low[i].isNaN()) drawLine(color, Offset(x(i), y(d.high[i])), Offset(x(i), y(d.low[i])), strokeWidth = 1.dp.toPx())
                if (!o.isNaN() && !cl.isNaN()) {
                    val bodyTop = y(maxOf(o, cl))
                    drawRect(color, Offset(x(i) - slot * 0.35f, bodyTop), Size(slot * 0.7f, maxOf(1f, y(minOf(o, cl)) - bodyTop)))
                }
            }
        } else {
            val line = Path()
            val area = Path()
            var start = -1
            var end = -1
            for (i in 0 until d.size) {
                val v = d.close[i]
                if (v.isNaN()) continue
                if (start < 0) { start = i; line.moveTo(x(i), y(v)); area.moveTo(x(i), plot); area.lineTo(x(i), y(v)) } else { line.lineTo(x(i), y(v)); area.lineTo(x(i), y(v)) }
                end = i
            }
            if (start >= 0) {
                area.lineTo(x(end), plot)
                area.close()
                drawPath(area, c.chartAccent.copy(alpha = 0.1f))
                drawPath(line, c.chartAccent, style = Stroke(width = 2.dp.toPx()))
            }
        }

        d.averages.forEach { (n, series) ->
            val path = Path()
            var started = false
            for (i in series.indices) {
                val v = series[i]
                if (v.isNaN()) continue
                if (!started) { path.moveTo(x(i), y(v)); started = true } else path.lineTo(x(i), y(v))
            }
            val long = n >= 200
            drawPath(
                path, if (long) c.textSecondary else c.chartMa,
                style = Stroke(width = 1.5.dp.toPx(), pathEffect = if (long) PathEffect.dashPathEffect(floatArrayOf(5.dp.toPx(), 4.dp.toPx())) else null),
            )
        }
    }
    Row {
        MutedText(chartTime(bars.first().t, bars), Modifier.weight(1f))
        MutedText(chartTime(bars.last().t, bars))
    }
    if (!valuesTable) return
    GhostButton(if (table) "Hide the values table" else "Show the values as a table", { table = !table })
    if (table) ValuesTable(bars, currency, candle, volume)
}

/** The chart's values as rows, newest last (desktop's table under the chart). */
@Composable
private fun ValuesTable(bars: List<Bar>, currency: String, candle: Boolean, volume: Boolean) {
    LazyColumn(
        Modifier.fillMaxWidth().height(280.dp).clip(JvShapes.md).background(JvTheme.colors.bgSunken),
        verticalArrangement = Arrangement.spacedBy(JvSpace.xxs),
    ) {
        items(bars) { b ->
            val prices = if (candle) {
                "O ${formatPrice(b.o, currency)}  H ${formatPrice(b.h, currency)}  L ${formatPrice(b.l, currency)}  C ${formatPrice(b.c, currency)}"
            } else {
                formatPrice(b.c, currency)
            }
            Text(
                listOfNotNull(chartTime(b.t, bars, full = true), prices, if (volume) "Volume ${formatDecimal(b.v, places = 0)}" else null).joinToString(" · "),
                Modifier.padding(horizontal = JvSpace.md, vertical = JvSpace.xxs), style = MaterialTheme.typography.bodySmall.tabular(),
            )
        }
    }
}

/** One bar of a [BarChart]: [label] names it under the chart and in the values table, [text]
 *  is its value as shown (with a sign where the value can be negative). */
internal data class BarPoint(val label: String, val value: Double, val text: String)

/** Bars from a zero baseline, one per point: positive up in the chart accent, negative down
 *  in the negative colour. TalkBack reads [summary]; the toggle lists every value as text. */
@Composable
internal fun BarChart(bars: List<BarPoint>, summary: String, height: Int = 160) {
    val c = JvTheme.colors
    var table by rememberSaveable { mutableStateOf(false) }
    Bars(bars, summary, height)
    if (bars.isNotEmpty()) {
        // The summary and the values table already name the days.
        Row(Modifier.clearAndSetSemantics {}) {
            MutedText(bars.first().label, Modifier.weight(1f))
            MutedText(bars.last().label)
        }
    }
    GhostButton(if (table) "Hide the values table" else "Show the values as a table", { table = !table })
    if (table) {
        Column(Modifier.fillMaxWidth().clip(JvShapes.md).background(c.bgSunken).padding(vertical = JvSpace.xxs)) {
            bars.forEach { b ->
                Text(
                    "${b.label} · ${b.text}",
                    Modifier.padding(horizontal = JvSpace.md, vertical = JvSpace.xxs), style = MaterialTheme.typography.bodySmall.tabular(),
                )
            }
        }
    }
}

/** The bars of a [BarChart] alone, for a tile; TalkBack reads [summary]. */
@Composable
internal fun Bars(bars: List<BarPoint>, summary: String, height: Int) {
    val c = JvTheme.colors
    Canvas(Modifier.fillMaxWidth().height(height.dp).semantics { contentDescription = summary }) {
        val top = maxOf(0.0, bars.maxOfOrNull { it.value } ?: 0.0)
        val bottom = minOf(0.0, bars.minOfOrNull { it.value } ?: 0.0)
        val span = top - bottom
        fun y(v: Double) = if (span > 0) ((top - v) / span * size.height).toFloat() else size.height
        val zero = y(0.0)
        val slot = size.width / maxOf(1, bars.size)
        bars.forEachIndexed { i, b ->
            val y = y(b.value)
            drawRect(if (b.value < 0) c.negativeSolid else c.chartAccent, Offset(slot * (i + 0.15f), minOf(y, zero)), Size(slot * 0.7f, abs(zero - y)))
        }
        drawLine(c.separator, Offset(0f, zero), Offset(size.width, zero), strokeWidth = 1f)
    }
}

/** A small line of [values] (oldest first) scaled to its own range, for a tile. TalkBack reads
 *  [summary]; the page the tile opens has the full chart and its values table. */
@Composable
internal fun Sparkline(values: List<Double>, summary: String, height: Int = 32) {
    val c = JvTheme.colors
    Canvas(Modifier.fillMaxWidth().height(height.dp).semantics { contentDescription = summary }) {
        if (values.size < 2) return@Canvas
        val top = values.max()
        val bottom = values.min()
        val span = (top - bottom).takeIf { it > 0 } ?: 1.0
        val stroke = 2.dp.toPx()
        val line = Path()
        values.forEachIndexed { i, v ->
            val x = size.width * i / (values.size - 1)
            val y = stroke + ((top - v) / span * (size.height - 2 * stroke)).toFloat()
            if (i == 0) line.moveTo(x, y) else line.lineTo(x, y)
        }
        drawPath(line, c.chartAccent, style = Stroke(width = stroke))
    }
}
