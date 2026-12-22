// HXD port of ComfyUI-EnumCombo: serialization/runtime state resolution.
// Namespace-only changes; algorithms are verbatim from the original pack.
import {
	STRING_WIDGET_NAMES,
	getGraphLink,
	getInputLink,
	getNodeWidgets,
	getSourceNodeForInput,
	getWidget,
	iterateGraphLinks,
	parseEnumNames,
} from "./enum_combo_shared.mjs";

const MAX_SERIALIZED_GRAPH_DEPTH = 1000;

/**
 * Node ids reach the extension twice: the serialised payload keeps them as
 * numbers while the runtime graph hands them out as strings. Keying the cached
 * state by text keeps a payload lookup working inside a subgraph definition,
 * where the two never match otherwise.
 */
export function enumStateKey(nodeId)
{
	return nodeId == null ? null : String(nodeId);
}

function getSerializedNodeById(graphData, nodeId)
{
	if (!Array.isArray(graphData?.nodes))
	{
		return null;
	}

	return graphData.nodes.find((node) => node?.id === nodeId) || null;
}

function getSerializedGraphLink(graphData, linkId)
{
	if (!graphData || linkId == null)
	{
		return null;
	}

	const links = graphData.links;
	if (Array.isArray(links))
	{
		return links.find((link) =>
		{
			if (Array.isArray(link))
			{
				return link[0] === linkId;
			}

			return link?.id === linkId;
		}) || null;
	}

	if (links && typeof links === "object")
	{
		const directLink = links[linkId];
		if (directLink)
		{
			return directLink;
		}

		return Object.values(links).find((link) =>
		{
			if (Array.isArray(link))
			{
				return link[0] === linkId;
			}

			return link?.id === linkId;
		}) || null;
	}

	return null;
}

function getSerializedLinkOriginId(link)
{
	if (Array.isArray(link))
	{
		return link[1] ?? null;
	}

	return link?.origin_id ?? null;
}

function getSerializedSourceNodeForInput(graphData, nodeData, inputName)
{
	const inputs = Array.isArray(nodeData?.inputs) ? nodeData.inputs : [];
	const inputIndex = inputs.findIndex((item) => item?.name === inputName);
	if (inputIndex < 0)
	{
		return null;
	}

	const link = getSerializedGraphLink(graphData, inputs[inputIndex].link)
		?? getSerializedLinkForInput(graphData, nodeData, inputIndex);
	const originId = getSerializedLinkOriginId(link);

	return originId == null ? null : getSerializedNodeById(graphData, originId);
}

function getSerializedLinkForInput(graphData, nodeData, inputIndex)
{
	for (const link of iterateGraphLinks(graphData))
	{
		if (getSerializedTargetId(link) === nodeData?.id && getSerializedTargetSlot(link) === inputIndex)
		{
			return link;
		}
	}

	return null;
}

function getSerializedTargetId(link)
{
	if (Array.isArray(link))
	{
		return link[3] ?? null;
	}

	return link?.target_id ?? null;
}

function getSerializedTargetSlot(link)
{
	if (Array.isArray(link))
	{
		return link[4] ?? null;
	}

	return link?.target_slot ?? null;
}

function getSerializedStringWidgetValue(nodeData)
{
	if (!nodeData)
	{
		return null;
	}

	const widgetValues = Array.isArray(nodeData.widgets_values) ? nodeData.widgets_values : [];
	const inputs = Array.isArray(nodeData.inputs) ? nodeData.inputs : [];

	for (const name of STRING_WIDGET_NAMES)
	{
		const input = inputs.find((item) => item?.widget?.name === name && item.link == null);
		if (!input)
		{
			continue;
		}

		const inputIndex = inputs.indexOf(input);
		if (inputIndex >= 0 && typeof widgetValues[inputIndex] === "string")
		{
			return widgetValues[inputIndex];
		}
	}

	if (widgetValues.length === 1 && typeof widgetValues[0] === "string")
	{
		return widgetValues[0];
	}

	const serialized_string_values = widgetValues.filter((value) => typeof value === "string");
	if (serialized_string_values.length === 1)
	{
		return serialized_string_values[0];
	}

	return null;
}

function getSerializedLinkedStringValue(graphData, nodeData, visited = new Set())
{
	if (!nodeData || visited.has(nodeData.id))
	{
		return null;
	}

	visited.add(nodeData.id);

	const widgetValue = getSerializedStringWidgetValue(nodeData);
	if (widgetValue !== null)
	{
		return widgetValue;
	}

	for (const input of nodeData.inputs || [])
	{
		const link = getSerializedGraphLink(graphData, input.link);
		const originId = getSerializedLinkOriginId(link);
		const sourceNode = originId == null ? null : getSerializedNodeById(graphData, originId);
		const linkedValue = getSerializedLinkedStringValue(graphData, sourceNode, visited);

		if (linkedValue !== null)
		{
			return linkedValue;
		}
	}

	return null;
}

function getSerializedChoiceValue(nodeData)
{
	if (!nodeData)
	{
		return null;
	}

	const widgetValues = Array.isArray(nodeData.widgets_values) ? nodeData.widgets_values : [];
	if (widgetValues.length > 0 && typeof widgetValues[0] === "string")
	{
		return widgetValues[0];
	}

	return null;
}

export function buildSerializedEnumState(graphData, nodeNames)
{
	const definitions = new Map();
	const choices = new Map();

	for (const graph of collectSerializedGraphs(graphData))
	{
		const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];

		for (const nodeData of nodes)
		{
			if (!nodeNames.has(nodeData?.type))
			{
				continue;
			}

			const nodeKey = enumStateKey(nodeData.id);
			if (nodeKey === null)
			{
				continue;
			}

			const linkedSourceNode = getSerializedSourceNodeForInput(graph, nodeData, "enum_definition");
			const definitionValue = getSerializedLinkedStringValue(graph, linkedSourceNode);
			if (typeof definitionValue === "string")
			{
				definitions.set(nodeKey, definitionValue);
			}

			const choiceValue = getSerializedChoiceValue(nodeData);
			if (typeof choiceValue === "string")
			{
				choices.set(nodeKey, choiceValue);
			}
		}
	}

	return {
		definitions,
		choices,
	};
}

/**
 * The root payload plus every subgraph definition, each with its own links.
 * Serialised Enum Combo nodes nested in a subgraph are not in `graphData.nodes`,
 * so without this their definitions never reach the cached fallback.
 */
export function collectSerializedGraphs(graphData, depth = 0)
{
	const graphs = [];
	if (!graphData || depth > MAX_SERIALIZED_GRAPH_DEPTH)
	{
		return graphs;
	}

	graphs.push(graphData);

	const subgraphs = graphData.definitions?.subgraphs;
	if (Array.isArray(subgraphs))
	{
		for (const subgraph of subgraphs)
		{
			graphs.push(...collectSerializedGraphs(subgraph, depth + 1));
		}
	}

	return graphs;
}

function getCachedDefinitionValue(node, serializedEnumDefinitions)
{
	if (typeof node?.hxdEnumCachedDefinition === "string")
	{
		return node.hxdEnumCachedDefinition;
	}

	if (!hasLinkedDefinitionInput(node))
	{
		return null;
	}

	const serializedDefinition = serializedEnumDefinitions.get(enumStateKey(node?.id));
	return typeof serializedDefinition === "string" ? serializedDefinition : null;
}

export function getPreferredChoiceValue(node, widget, availableValues, serializedEnumChoices)
{
	const candidateValues = [
		widget?.value,
		node?.hxdEnumCachedChoice,
		serializedEnumChoices.get(enumStateKey(node?.id)),
	];
	const widgetValues = Array.isArray(node?.widgets_values) ? node.widgets_values : [];
	if (widgetValues.length === 1 && typeof widgetValues[0] === "string")
	{
		candidateValues.push(widgetValues[0]);
	}

	for (const candidateValue of candidateValues)
	{
		if (typeof candidateValue === "string" && availableValues.includes(candidateValue))
		{
			return candidateValue;
		}
	}

	return null;
}

function getStringWidgets(node)
{
	return getNodeWidgets(node).filter((widget) => typeof widget?.value === "string");
}

function getStringWidgetValue(node)
{
	if (!node)
	{
		return null;
	}

	const widgets = getNodeWidgets(node);
	const widget_values = Array.isArray(node.widgets_values) ? node.widgets_values : [];

	for (const name of STRING_WIDGET_NAMES)
	{
		const widget = widgets.find((item) => item.name === name);
		if (typeof widget?.value === "string")
		{
			return widget.value;
		}
	}

	for (const name of STRING_WIDGET_NAMES)
	{
		const widget_index = widgets.findIndex((item) => item.name === name);
		if (widget_index >= 0 && typeof widget_values[widget_index] === "string")
		{
			return widget_values[widget_index];
		}
	}

	const inputs = Array.isArray(node.inputs) ? node.inputs : [];
	for (const name of STRING_WIDGET_NAMES)
	{
		const input_index = inputs.findIndex((input) => input?.widget?.name === name);
		if (input_index >= 0 && typeof widget_values[input_index] === "string")
		{
			return widget_values[input_index];
		}
	}

	const stringWidget = widgets.find((widget) => typeof widget?.value === "string");
	if (typeof stringWidget?.value === "string")
	{
		return stringWidget.value;
	}

	if (widget_values.length === 1 && typeof widget_values[0] === "string")
	{
		return widget_values[0];
	}

	const serialized_string_values = widget_values.filter((value) => typeof value === "string");
	if (serialized_string_values.length === 1)
	{
		return serialized_string_values[0];
	}

	return null;
}

function getLinkedStringValue(node, visited = new Set())
{
	if (!node || visited.has(node.id))
	{
		return null;
	}

	visited.add(node.id);

	const widgetValue = getStringWidgetValue(node);
	if (widgetValue !== null)
	{
		return widgetValue;
	}

	for (const input of node.inputs || [])
	{
		const link = getGraphLink(node.graph, input.link);
		const sourceNode = link ? node.graph?.getNodeById?.(link.origin_id) : null;
		const linkedValue = getLinkedStringValue(sourceNode, visited);

		if (linkedValue !== null)
		{
			return linkedValue;
		}
	}

	return null;
}

function collectLinkedStringNodes(node, results = new Set(), visited = new Set())
{
	if (!node || visited.has(node.id))
	{
		return results;
	}

	visited.add(node.id);

	if (getStringWidgetValue(node) !== null)
	{
		results.add(node);
		return results;
	}

	for (const input of node.inputs || [])
	{
		const link = getGraphLink(node.graph, input.link);
		const sourceNode = link ? node.graph?.getNodeById?.(link.origin_id) : null;
		collectLinkedStringNodes(sourceNode, results, visited);
	}

	return results;
}

export function hasLinkedDefinitionInput(node)
{
	const input = node?.inputs?.find((item) => item?.name === "enum_definition");
	return getInputLink(node, input) != null;
}

/**
 * Whether the node's definition is only reachable through a link. The compact
 * node has no `enum_definition` widget, so an unresolved definition means the
 * link has not been restored yet, never that there is nothing to resolve.
 */
export function expectsLinkedDefinition(node)
{
	return hasLinkedDefinitionInput(node) || getWidget(node, "enum_definition") == null;
}

export function collectDefinitionWidgets(enumNode)
{
	const widgets = new Set();

	if (hasLinkedDefinitionInput(enumNode))
	{
		const sourceNode = getSourceNodeForInput(enumNode, "enum_definition");
		const stringNodes = collectLinkedStringNodes(sourceNode);

		for (const stringNode of stringNodes)
		{
			for (const widget of getStringWidgets(stringNode))
			{
				widgets.add(widget);
			}
		}

		return widgets;
	}

	const definitionWidget = getWidget(enumNode, "enum_definition");
	if (typeof definitionWidget?.value === "string")
	{
		widgets.add(definitionWidget);
	}

	return widgets;
}

export function getDefinitionValue(node, serializedEnumDefinitions)
{
	const hasLinkedDefinition = hasLinkedDefinitionInput(node);
	const sourceNode = getSourceNodeForInput(node, "enum_definition");
	const linkedValue = getLinkedStringValue(sourceNode);

	if (linkedValue !== null)
	{
		node.hxdEnumCachedDefinition = linkedValue;
		return linkedValue;
	}

	const cachedDefinition = getCachedDefinitionValue(node, serializedEnumDefinitions);
	if (cachedDefinition !== null)
	{
		return cachedDefinition;
	}
	if (hasLinkedDefinition)
	{
		return null;
	}

	const definitionWidget = getWidget(node, "enum_definition");
	if (definitionWidget)
	{
		if (typeof definitionWidget.value === "string")
		{
			node.hxdEnumCachedDefinition = definitionWidget.value;
		}

		return definitionWidget.value;
	}

	return null;
}

export function getCurrentChoiceValues(node, serializedEnumDefinitions)
{
	return parseEnumNames(getDefinitionValue(node, serializedEnumDefinitions));
}
