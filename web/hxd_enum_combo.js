// HXD port of ComfyUI-EnumCombo: dynamic enum dropdown refresh extension.
// Node names, extension id and private properties are namespaced to HXD;
// algorithms are verbatim from the original pack.
import { app } from "../../scripts/app.js";
import {
	FALLBACK_CHOICES,
	NODE_NAMES,
	cloneValues,
	getRegisteredNodeTypes,
	getSubgraphInputTarget,
	getWidget,
	getWidgetValues,
	isEnumNode,
	isEnumNodeType,
	parseEnumNames,
	sameId,
	setWidgetOptionValues,
} from "./hxd_shared/enum_combo_shared.mjs";
import {
	buildSerializedEnumState,
	collectDefinitionWidgets,
	enumStateKey,
	expectsLinkedDefinition,
	getCurrentChoiceValues,
	getDefinitionValue,
	getPreferredChoiceValue,
	hasLinkedDefinitionInput,
} from "./hxd_shared/enum_combo_state.mjs";

const EXTENSION_NAME = "HXD.EnumCombo.DynamicChoices";
const GRAPH_REFRESH_ATTEMPTS = 6;
const NODE_REFRESH_ATTEMPTS = 8;
const MODE_REFRESH_ATTEMPTS = 12;
const GRAPH_REFRESH_DELAY_MS = 75;

let graph_refresh_token = 0;
let load_graph_hook_installed = false;
let vue_nodes_hook_installed = false;
let serialized_enum_definitions = new Map();
let serialized_enum_choices = new Map();
const node_refresh_tokens = new Map();

function bindSourceWidgetRefresh(enumNode)
{
	clearSourceWidgetRefresh(enumNode);

	const sourceWidgets = collectDefinitionWidgets(enumNode);
	for (const widget of sourceWidgets)
	{
		if (!widget.hxdEnumSubscribers)
		{
			const current_callback = typeof widget.callback === "function" ? widget.callback : null;
			const original_callback = current_callback?.__hxd_enum_wrapper === true
				? current_callback.__hxd_enum_original_callback || null
				: current_callback;

			widget.hxdEnumSubscribers = new Set();
			widget.hxdEnumOriginalCallback = original_callback;

			const wrapped_callback = function()
			{
				const result = widget.hxdEnumOriginalCallback?.apply(this, arguments);

				for (const subscriber of Array.from(widget.hxdEnumSubscribers))
				{
					if (!subscriber.graph)
					{
						widget.hxdEnumSubscribers.delete(subscriber);
						continue;
					}

					refreshEnumChoices(subscriber);
				}

				return result;
			};

			wrapped_callback.__hxd_enum_wrapper = true;
			wrapped_callback.__hxd_enum_original_callback = original_callback;
			widget.hxdEnumWrappedCallback = wrapped_callback;
			widget.callback = wrapped_callback;
		}

		widget.hxdEnumSubscribers.add(enumNode);
	}

	enumNode.hxdEnumSourceWidgets = sourceWidgets;
}

function clearSourceWidgetRefresh(enumNode)
{
	const sourceWidgets = enumNode?.hxdEnumSourceWidgets;
	if (!(sourceWidgets instanceof Set))
	{
		return;
	}

	for (const widget of Array.from(sourceWidgets))
	{
		if (!widget?.hxdEnumSubscribers)
		{
			continue;
		}

		widget.hxdEnumSubscribers.delete(enumNode);

		if (widget.hxdEnumSubscribers.size === 0)
		{
			if (widget.callback === widget.hxdEnumWrappedCallback)
			{
				widget.callback = widget.hxdEnumOriginalCallback || undefined;
			}

			delete widget.hxdEnumOriginalCallback;
			delete widget.hxdEnumWrappedCallback;
			delete widget.hxdEnumSubscribers;
		}
	}

	sourceWidgets.clear();
}

function setComboValues(node, widget, values)
{
	if (!widget || widget.hxdEnumUpdating)
	{
		return;
	}

	widget.hxdEnumUpdating = true;

	try
	{
		const nextValues = Array.isArray(values) && values.length > 0 ? cloneValues(values) : cloneValues(FALLBACK_CHOICES);
		const preferredValue = getPreferredChoiceValue(node, widget, nextValues, serialized_enum_choices);

		widget.hxdEnumValues = nextValues;
		widget.values = cloneValues(nextValues);
		setWidgetOptionValues(widget, cloneValues(nextValues));

		if (typeof preferredValue === "string" && nextValues.includes(preferredValue))
		{
			if (widget.value !== preferredValue)
			{
				widget.value = preferredValue;
			}

			node.hxdEnumCachedChoice = preferredValue;
			return;
		}

		if (!nextValues.includes(widget.value) && widget.value !== nextValues[0])
		{
			widget.value = nextValues[0];
		}

		if (typeof widget.value === "string")
		{
			node.hxdEnumCachedChoice = widget.value;
		}
	}
	finally
	{
		widget.hxdEnumUpdating = false;
	}
}

function setChoiceValue(widget, node, value, options)
{
	if (typeof widget?.setValue === "function")
	{
		widget.setValue(value, options);
	}
	else
	{
		const oldValue = widget.value;
		widget.value = value;
		widget.callback?.(widget.value, options.canvas, node, options.canvas?.graph_mouse, options.e);
		node.onWidgetChanged?.(widget.name ?? "", value, oldValue, widget);
		if (node.graph)
		{
			node.graph._version += 1;
		}
	}

	if (typeof widget?.value === "string")
	{
		node.hxdEnumCachedChoice = widget.value;
	}

	node.graph?.setDirtyCanvas?.(true, true);
}

function changeChoiceByDelta(widget, node, delta, options)
{
	const values = getCurrentChoiceValues(node, serialized_enum_definitions);
	const currentIndex = Math.max(0, values.indexOf(String(widget.value)));
	const nextIndex = Math.max(0, Math.min(values.length - 1, currentIndex + delta));
	const nextValue = values[nextIndex];

	setComboValues(node, widget, values);
	setChoiceValue(widget, node, nextValue, options);
}

function showChoiceMenu(widget, node, options)
{
	const contextMenuClass = globalThis?.LiteGraph?.ContextMenu;
	if (!contextMenuClass)
	{
		return;
	}

	const values = getCurrentChoiceValues(node, serialized_enum_definitions);
	setComboValues(node, widget, values);

	new contextMenuClass(values, {
		scale: Math.max(1, options.canvas.ds.scale),
		event: options.e,
		className: "dark",
		callback: (value) =>
		{
			setChoiceValue(widget, node, value, options);
		},
	});
}

function refreshEnumChoices(node)
{
	if (!node || node.hxdEnumRefreshing || !isEnumNode(node))
	{
		return;
	}

	node.hxdEnumRefreshing = true;

	try
	{
		const choiceWidget = getWidget(node, "choice");
		const enumDefinition = getDefinitionValue(node, serialized_enum_definitions);
		const hasLinkedDefinition = hasLinkedDefinitionInput(node);

		if (!choiceWidget)
		{
			return;
		}
		// A linked definition can be briefly invisible while the frontend
		// rebuilds a subgraph definition. Writing the OPTION_A/OPTION_B fallback
		// there is what leaves a node stuck on defaults until the page reloads,
		// so keep the current members and retry instead.
		if (typeof enumDefinition !== "string" && expectsLinkedDefinition(node))
		{
			scheduleNodeRefresh(node, NODE_REFRESH_ATTEMPTS);
			return;
		}

		const names = parseEnumNames(enumDefinition);
		const currentValues = getWidgetValues(choiceWidget);
		const valuesChanged = JSON.stringify(names) !== JSON.stringify(currentValues);
		const valueChanged = !names.includes(choiceWidget.value);
		const isFallbackValues = names.length === FALLBACK_CHOICES.length
			&& names.every((name, index) => name === FALLBACK_CHOICES[index]);

		if (typeof enumDefinition === "string")
		{
			node.hxdEnumCachedDefinition = enumDefinition;
		}

		if (valuesChanged || valueChanged)
		{
			setComboValues(node, choiceWidget, names);
			node.graph?.setDirtyCanvas?.(true, true);
		}

		syncPromotedHostWidgets(node, names);

		if (isFallbackValues && hasLinkedDefinitionInput(node))
		{
			scheduleNodeRefresh(node, NODE_REFRESH_ATTEMPTS);
		}
	}
	finally
	{
		node.hxdEnumRefreshing = false;
	}
}

/**
 * A host subgraph input stores a deep clone of the interior widget's options
 * when the widget is promoted, so a later definition refresh never reaches the
 * promoted `choice` widget. Push the resolved list onto every host projection
 * that forwards to this node's choice widget.
 */
function syncPromotedHostWidgets(enumNode, names)
{
	for (const entry of promotedHostWidgetsForEnum(enumNode))
	{
		if (JSON.stringify(hostWidgetValues(entry.widget)) === JSON.stringify(names))
		{
			continue;
		}

		try
		{
			setComboValues(entry.node, entry.widget, names);
		}
		catch (error)
		{
			// A projection we cannot write must not abort the refresh pass.
		}
	}
}

/**
 * The option list the host widget actually renders, ignoring this extension's
 * own cache so a stale store copy is still detected as stale.
 */
function hostWidgetValues(widget)
{
	const stateValues = widget?._state?.options?.values;
	if (Array.isArray(stateValues))
	{
		return stateValues;
	}

	const optionValues = widget?.options?.values;
	return Array.isArray(optionValues) ? optionValues : [];
}

function promotedHostWidgetsForEnum(enumNode)
{
	const subgraph = enumNode?.graph;
	if (!subgraph || typeof subgraph.getNodeById !== "function")
	{
		return [];
	}

	const inputs = Array.isArray(enumNode.inputs) ? enumNode.inputs : [];
	const choiceIndex = inputs.findIndex((input) => input?.name === "choice");
	if (choiceIndex < 0)
	{
		return [];
	}

	const results = [];

	for (const hostNode of collectHostNodes(subgraph))
	{
		const hostInputs = Array.isArray(hostNode.inputs) ? hostNode.inputs : [];
		for (let index = 0; index < hostInputs.length; index++)
		{
			const input = hostInputs[index];
			if (!input?.widgetId)
			{
				continue;
			}

			const target = getSubgraphInputTarget(subgraph, index);
			if (!target || !sameId(target.nodeId, enumNode.id) || !sameId(target.slot, choiceIndex))
			{
				continue;
			}

			const widget = hostNode.widgets?.find((entry) => entry?.widgetId === input.widgetId)
				?? hostNode.widgets?.find((entry) => entry?.name === input.name && entry?.widgetId == null)
				?? input._widget;
			if (widget)
			{
				results.push({ node: hostNode, widget });
			}
		}
	}

	return results;
}

/** Every node that instantiates the given subgraph, at any nesting depth. */
function collectHostNodes(subgraph)
{
	const results = [];
	const visited = new Set();

	for (const graph of [app?.graph, app?.canvas?.graph])
	{
		walkHostNodes(graph, subgraph, results, visited);
	}

	return results;
}

function walkHostNodes(graph, subgraph, results, visited)
{
	if (!graph || visited.has(graph))
	{
		return;
	}

	visited.add(graph);

	const nodes = Array.isArray(graph._nodes) ? graph._nodes : [];
	for (const node of nodes)
	{
		if (node?.subgraph === subgraph)
		{
			results.push(node);
		}
		if (node?.subgraph)
		{
			walkHostNodes(node.subgraph, subgraph, results, visited);
		}
	}
}

function bindPromotedWidgetSync(enumNode)
{
	const events = enumNode?.graph?.events;
	if (!events?.addEventListener || enumNode.hxdEnumPromotionSyncBound)
	{
		return;
	}

	enumNode.hxdEnumPromotionSyncBound = true;
	events.addEventListener("widget-promoted", () =>
	{
		refreshEnumChoices(enumNode);
	});
}

function installVueNodesHook()
{
	const settings = app?.ui?.settings;
	if (vue_nodes_hook_installed || typeof settings?.addEventListener !== "function")
	{
		return;
	}

	settings.addEventListener("Comfy.VueNodes.Enabled.change", () =>
	{
		scheduleGraphRefresh(MODE_REFRESH_ATTEMPTS);
	});
	vue_nodes_hook_installed = true;
}

function bindChoiceWidgetRefresh(node)
{
	const choiceWidget = getWidget(node, "choice");

	if (!choiceWidget)
	{
		return;
	}

	const initialValues = getWidgetValues(choiceWidget);
	const nextValues = initialValues.length > 0 ? cloneValues(initialValues) : cloneValues(FALLBACK_CHOICES);
	choiceWidget.hxdEnumValues = cloneValues(nextValues);
	choiceWidget.values = cloneValues(nextValues);
	setWidgetOptionValues(choiceWidget, cloneValues(nextValues));

	if (choiceWidget.hxdEnumRefreshBound)
	{
		return;
	}

	const originalCallback = choiceWidget.callback;
	choiceWidget.callback = function()
	{
		const result = originalCallback?.apply(this, arguments);
		const targetNode = this?.node || node;

		if (targetNode && typeof this?.value === "string")
		{
			targetNode.hxdEnumCachedChoice = this.value;
		}

		return result;
	};

	const originalOnClick = choiceWidget.onClick;
	choiceWidget.onClick = function(options)
	{
		const targetNode = options?.node || this?.node || node;
		if (!targetNode)
		{
			return originalOnClick?.apply(this, arguments);
		}

		refreshEnumChoices(targetNode);

		const e = options?.e;
		const canvas = options?.canvas;
		if (!e || !canvas)
		{
			return originalOnClick?.apply(this, arguments);
		}

		const x = e.canvasX - targetNode.pos[0];
		const width = this.width || targetNode.size[0];
		if (x < 40)
		{
			changeChoiceByDelta(this, targetNode, -1, options);
			return;
		}

		if (x > width - 40)
		{
			changeChoiceByDelta(this, targetNode, 1, options);
			return;
		}

		showChoiceMenu(this, targetNode, options);
	};

	choiceWidget.canIncrement = function()
	{
		const targetNode = this?.node || node;
		const values = getCurrentChoiceValues(targetNode, serialized_enum_definitions);
		if (!(values.length > 1))
		{
			return false;
		}

		const firstValue = values[0];
		const lastValue = values[values.length - 1];
		if (firstValue === lastValue)
		{
			return true;
		}

		return this.value !== lastValue;
	};

	choiceWidget.canDecrement = function()
	{
		const targetNode = this?.node || node;
		const values = getCurrentChoiceValues(targetNode, serialized_enum_definitions);
		if (!(values.length > 1))
		{
			return false;
		}

		const firstValue = values[0];
		const lastValue = values[values.length - 1];
		if (firstValue === lastValue)
		{
			return true;
		}

		return this.value !== firstValue;
	};

	choiceWidget.incrementValue = function(options)
	{
		changeChoiceByDelta(this, options?.node || this?.node || node, 1, options);
	};

	choiceWidget.decrementValue = function(options)
	{
		changeChoiceByDelta(this, options?.node || this?.node || node, -1, options);
	};

	choiceWidget.hxdEnumRefreshBound = true;
}

function seedNodeStateFromSerializedData(node)
{
	const nodeKey = enumStateKey(node?.id);
	const serializedDefinition = serialized_enum_definitions.get(nodeKey);
	if (typeof serializedDefinition === "string" && typeof node?.hxdEnumCachedDefinition !== "string")
	{
		node.hxdEnumCachedDefinition = serializedDefinition;
	}

	const serializedChoice = serialized_enum_choices.get(nodeKey);
	if (typeof serializedChoice === "string" && typeof node?.hxdEnumCachedChoice !== "string")
	{
		node.hxdEnumCachedChoice = serializedChoice;
	}
}

function refreshEnumNode(node)
{
	if (!isEnumNode(node))
	{
		return;
	}

	seedNodeStateFromSerializedData(node);
	bindChoiceWidgetRefresh(node);
	bindSourceWidgetRefresh(node);
	bindPromotedWidgetSync(node);
	refreshEnumChoices(node);
}

function walkGraphNodes(graph, callback, visited_graphs = new Set())
{
	if (!graph || visited_graphs.has(graph))
	{
		return;
	}

	visited_graphs.add(graph);

	const nodes = Array.isArray(graph._nodes) ? graph._nodes : [];
	for (const node of nodes)
	{
		callback(node);

		if (node?.subgraph)
		{
			walkGraphNodes(node.subgraph, callback, visited_graphs);
		}
	}
}

function refreshAllEnumNodes()
{
	const visited_graphs = new Set();
	const graph_candidates = [
		app?.graph,
		app?.canvas?.graph,
	];

	for (const graph of graph_candidates)
	{
		walkGraphNodes(graph, (node) =>
		{
			if (!isEnumNode(node))
			{
				return;
			}

			refreshEnumNode(node);
		}, visited_graphs);
	}
}

function scheduleGraphRefresh(attempts = GRAPH_REFRESH_ATTEMPTS)
{
	graph_refresh_token += 1;
	const current_token = graph_refresh_token;

	const run_refresh = (remaining_attempts) =>
	{
		if (current_token !== graph_refresh_token)
		{
			return;
		}

		refreshAllEnumNodes();

		if (remaining_attempts > 1)
		{
			setTimeout(() =>
			{
				run_refresh(remaining_attempts - 1);
			}, GRAPH_REFRESH_DELAY_MS);
		}
	};

	setTimeout(() =>
	{
		run_refresh(Math.max(1, attempts));
	}, 0);
}

function scheduleNodeRefresh(node, attempts = NODE_REFRESH_ATTEMPTS)
{
	if (!node)
	{
		return;
	}

	if (node.id == null)
	{
		setTimeout(() =>
		{
			refreshEnumNode(node);
		}, 0);
		return;
	}

	const next_token = (node_refresh_tokens.get(node.id) || 0) + 1;
	node_refresh_tokens.set(node.id, next_token);

	const run_refresh = (remaining_attempts) =>
	{
		if (node_refresh_tokens.get(node.id) !== next_token)
		{
			return;
		}

		refreshEnumNode(node);

		if (remaining_attempts > 1)
		{
			setTimeout(() =>
			{
				run_refresh(remaining_attempts - 1);
			}, GRAPH_REFRESH_DELAY_MS);
		}
	};

	setTimeout(() =>
	{
		run_refresh(Math.max(1, attempts));
	}, 0);
}

function installLoadGraphHook()
{
	if (load_graph_hook_installed || typeof app?.loadGraphData !== "function")
	{
		return;
	}

	const original_load_graph_data = app.loadGraphData;
	app.loadGraphData = async function()
	{
		const graphData = arguments[0];
		const serializedState = buildSerializedEnumState(graphData, NODE_NAMES);
		serialized_enum_definitions = serializedState.definitions;
		serialized_enum_choices = serializedState.choices;

		const result = await original_load_graph_data.apply(this, arguments);
		scheduleGraphRefresh();
		return result;
	};

	load_graph_hook_installed = true;
}

function installNodeHooks(nodeType)
{
	if (!isEnumNodeType(nodeType) || !nodeType?.prototype || nodeType.prototype.__hxd_enum_hooks_installed)
	{
		return;
	}

	nodeType.prototype.__hxd_enum_hooks_installed = true;

	const onNodeCreated = nodeType.prototype.onNodeCreated;
	nodeType.prototype.onNodeCreated = function()
	{
		const result = onNodeCreated?.apply(this, arguments);
		bindChoiceWidgetRefresh(this);
		bindSourceWidgetRefresh(this);
		scheduleNodeRefresh(this);
		return result;
	};

	const onAdded = nodeType.prototype.onAdded;
	nodeType.prototype.onAdded = function()
	{
		const result = onAdded?.apply(this, arguments);
		scheduleNodeRefresh(this);
		return result;
	};

	const onConnectionsChange = nodeType.prototype.onConnectionsChange;
	nodeType.prototype.onConnectionsChange = function(type, slotIndex, isConnected, linkInfo, ioSlot)
	{
		onConnectionsChange?.apply(this, arguments);

		if (ioSlot?.name === "enum_definition" || this.inputs?.[slotIndex]?.name === "enum_definition")
		{
			if (!hasLinkedDefinitionInput(this))
			{
				delete this.hxdEnumCachedDefinition;
				serialized_enum_definitions.delete(enumStateKey(this.id));
			}

			bindSourceWidgetRefresh(this);
			scheduleNodeRefresh(this);
		}
	};

	const onConfigure = nodeType.prototype.onConfigure;
	nodeType.prototype.onConfigure = function(info)
	{
		const result = onConfigure?.apply(this, arguments);

		bindChoiceWidgetRefresh(this);
		requestAnimationFrame(() =>
		{
			bindSourceWidgetRefresh(this);
			scheduleNodeRefresh(this);
		});

		return result;
	};

	const onRemoved = nodeType.prototype.onRemoved;
	nodeType.prototype.onRemoved = function()
	{
		clearSourceWidgetRefresh(this);
		return onRemoved?.apply(this, arguments);
	};
}

function installExistingNodeHooks()
{
	for (const nodeType of getRegisteredNodeTypes())
	{
		installNodeHooks(nodeType);
	}
}

function create_extension_definition()
{
	return {
		name: EXTENSION_NAME,

		async setup()
		{
			installLoadGraphHook();
			installVueNodesHook();
			installExistingNodeHooks();
			scheduleGraphRefresh();
		},

		/**
		 * ComfyUI rewrites every combo's option list from the node definition
		 * before calling this hook (`app.reloadNodeDefs`, which a hot reload, the
		 * Refresh Node Definitions command and a missing-model refresh all run),
		 * and copies the interior options onto widgets promoted to subgraph
		 * inputs right after. Resolving here keeps a linked definition's members
		 * from being replaced by the definition's OPTION_A/OPTION_B defaults.
		 */
		refreshComboInNodes()
		{
			refreshAllEnumNodes();
		},

		async beforeRegisterNodeDef(nodeType, nodeData)
		{
			if (NODE_NAMES.has(nodeData.name))
			{
				installNodeHooks(nodeType);
			}
		}
	};
}

app.registerExtension(create_extension_definition());
